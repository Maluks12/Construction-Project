// Package cloudlog sends audit log batches to CloudWatch Logs (G37): one
// log group (AUDIT_LOG_GROUP), one stream per table. The worker's IAM role
// may only create streams and put events in that group: no delete, no
// retention change (deploy/RUNBOOK.md).
package cloudlog

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/cloudwatchlogs"
	"github.com/aws/aws-sdk-go-v2/service/cloudwatchlogs/types"
)

// PutLogEvents takes at most 10,000 events and 1,048,576 bytes, counting
// each message's UTF-8 bytes plus 26. These stay under both.
const (
	maxEvents     = 1000
	maxBatchBytes = 900_000
	eventOverhead = 26
)

type Sink struct {
	client  *cloudwatchlogs.Client
	group   string
	streams sync.Map // stream name → created
}

// New uses the default credential chain: the instance role on EC2.
func New(ctx context.Context, region, group string) (*Sink, error) {
	cfg, err := config.LoadDefaultConfig(ctx, config.WithRegion(region))
	if err != nil {
		return nil, fmt.Errorf("cloudlog: %w", err)
	}
	return &Sink{client: cloudwatchlogs.NewFromConfig(cfg), group: group}, nil
}

func (s *Sink) Destination(stream string) string { return "cloudwatch:" + s.group + "/" + stream }

// Put sends every message, all stamped at: CloudWatch wants a call's events
// in time order, and each message carries its row's own time.
func (s *Sink) Put(ctx context.Context, stream string, at time.Time, messages []string) error {
	if err := s.ensureStream(ctx, stream); err != nil {
		return err
	}
	ts := at.UnixMilli()
	for _, chunk := range Chunks(messages) {
		events := make([]types.InputLogEvent, len(chunk))
		for i, m := range chunk {
			events[i] = types.InputLogEvent{Message: aws.String(m), Timestamp: aws.Int64(ts)}
		}
		out, err := s.client.PutLogEvents(ctx, &cloudwatchlogs.PutLogEventsInput{
			LogGroupName: aws.String(s.group), LogStreamName: aws.String(stream), LogEvents: events,
		})
		if err != nil {
			return fmt.Errorf("cloudlog: put %s: %w", stream, err)
		}
		// A rejected event isn't stored: the batch isn't shipped.
		if r := out.RejectedLogEventsInfo; r != nil {
			return fmt.Errorf("cloudlog: put %s: events rejected (too new from %v, too old to %v, expired to %v)",
				stream, deref(r.TooNewLogEventStartIndex), deref(r.TooOldLogEventEndIndex), deref(r.ExpiredLogEventEndIndex))
		}
	}
	return nil
}

func (s *Sink) ensureStream(ctx context.Context, stream string) error {
	if _, ok := s.streams.Load(stream); ok {
		return nil
	}
	_, err := s.client.CreateLogStream(ctx, &cloudwatchlogs.CreateLogStreamInput{
		LogGroupName: aws.String(s.group), LogStreamName: aws.String(stream),
	})
	var exists *types.ResourceAlreadyExistsException
	if err != nil && !errors.As(err, &exists) {
		return fmt.Errorf("cloudlog: create stream %s: %w", stream, err)
	}
	s.streams.Store(stream, true)
	return nil
}

// Chunks splits messages, in order, into PutLogEvents-sized calls.
func Chunks(messages []string) [][]string {
	var out [][]string
	start, size := 0, 0
	for i, m := range messages {
		n := len(m) + eventOverhead
		if i > start && (i-start == maxEvents || size+n > maxBatchBytes) {
			out = append(out, messages[start:i])
			start, size = i, 0
		}
		size += n
	}
	if start < len(messages) {
		out = append(out, messages[start:])
	}
	return out
}

func deref(p *int32) any {
	if p == nil {
		return "none"
	}
	return *p
}

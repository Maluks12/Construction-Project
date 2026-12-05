package cloudlog

import (
	"slices"
	"strings"
	"testing"
)

// Chunks keeps every message, in order, within PutLogEvents' limits.
func TestChunks(t *testing.T) {
	big := strings.Repeat("x", 100_000)
	cases := map[string]struct {
		msgs  []string
		sizes []int
	}{
		"none":            {nil, nil},
		"one":             {[]string{"a"}, []int{1}},
		"event count":     {slices.Repeat([]string{"a"}, 2500), []int{1000, 1000, 500}},
		"bytes":           {slices.Repeat([]string{big}, 20), []int{8, 8, 4}},
		"one over budget": {[]string{strings.Repeat("y", maxBatchBytes)}, []int{1}},
	}
	for name, c := range cases {
		got := Chunks(c.msgs)
		var sizes []int
		var flat []string
		for _, ch := range got {
			sizes = append(sizes, len(ch))
			flat = append(flat, ch...)
			bytes := 0
			for _, m := range ch {
				bytes += len(m) + eventOverhead
			}
			if len(ch) > maxEvents || (len(ch) > 1 && bytes > maxBatchBytes) {
				t.Errorf("%s: a chunk of %d events, %d bytes", name, len(ch), bytes)
			}
		}
		if !slices.Equal(sizes, c.sizes) || !slices.Equal(flat, c.msgs) {
			t.Errorf("%s: chunk sizes %v, want %v (order kept: %v)", name, sizes, c.sizes, slices.Equal(flat, c.msgs))
		}
	}
}

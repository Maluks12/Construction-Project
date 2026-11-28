// A button that switches the sidebar to a site and opens one of its pages.
// Every site-scoped page reads its site from the sidebar, so a record on
// another site opens this way (as the overview's site rows do).

import { chooseSite } from "@/app/actions/site";

export function SiteLink({
  siteId,
  to,
  children,
  className,
}: {
  siteId: string;
  to: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <form action={chooseSite} className="inline">
      <input type="hidden" name="site_id" value={siteId} />
      <input type="hidden" name="back" value={to} />
      <button type="submit" className={className ?? "link cursor-pointer text-left"}>
        {children}
      </button>
    </form>
  );
}

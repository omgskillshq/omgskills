import type { MouseEvent, ReactNode } from "react";

type AppLinkProps = {
  href: string | null;
  onActivate: (event: MouseEvent<HTMLElement>) => void;
  className?: string;
  title?: string;
  children: ReactNode;
  "aria-label"?: string;
  "aria-current"?: "page";
  "aria-expanded"?: boolean;
};
/** A real link where the place has an address, so search engines can follow it and a new tab
 * opens it; a plain click still moves inside the app. Without an address it stays a button. */
export function AppLink({ href, onActivate, children, ...rest }: AppLinkProps) {
  if (!href) return <button type="button" {...rest} onClick={onActivate}>{children}</button>;
  return <a href={href} {...rest} onClick={event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onActivate(event);
  }}>{children}</a>;
}

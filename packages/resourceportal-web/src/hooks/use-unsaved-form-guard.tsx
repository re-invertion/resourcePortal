import { useEffect, useRef, useState } from "react";
import { Button, Dialog } from "../components/design-system";

/**
 * Protect edits which have not been persisted to the API.
 * A saved App Group draft is NOT a dirty form: deployment is a separate action.
 * The capture listener also covers links outside the editor (sidebar/topbar).
 */
export function useUnsavedFormGuard() {
  const [dirty, setDirty] = useState(false);
  const [pendingHref, setPendingHref] = useState<string>();
  const approvedDeparture = useRef(false);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (approvedDeparture.current) {
        approvedDeparture.current = false;
        return;
      }
      event.preventDefault();
      event.returnValue = "";
    };
    const onNavigate = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest("a[href]");
      if (!link || link.hasAttribute("download") || link.getAttribute("target") === "_blank") return;
      const href = link.getAttribute("href");
      if (!href) return;
      const destination = new URL(href, window.location.href);
      if (destination.origin !== window.location.origin) return;
      if (destination.pathname === window.location.pathname && destination.search === window.location.search && destination.hash === window.location.hash) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setPendingHref(destination.href);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onNavigate, true);
    return () => {
      approvedDeparture.current = false;
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onNavigate, true);
    };
  }, [dirty]);

  function leave() {
    if (!pendingHref) return;
    approvedDeparture.current = true;
    setPendingHref(undefined);
    window.location.assign(pendingHref);
  }

  const dialog = <Dialog
    open={Boolean(pendingHref)}
    onClose={() => setPendingHref(undefined)}
    title="Leave this page?"
    description="You have unsaved changes. Leaving now discards your edits."
    danger
    actions={<>
      <Button onClick={() => setPendingHref(undefined)}>Keep editing</Button>
      <Button variant="danger" onClick={leave}>Discard and leave</Button>
    </>}
  />;

  return { dirty, markDirty: () => setDirty(true), clearDirty: () => setDirty(false), dialog };
}

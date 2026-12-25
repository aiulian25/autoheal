import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { rememberCsrfToken } from "./api-client.js";
import { SESSION_QUERY_KEY } from "./constants.js";

// Between this browser's own tabs of the dashboard alone; it carries one word and nothing about the person.
const CHANNEL = "autoheal-session";
const SIGNED_OUT = "signed-out";

const channel = () => (typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL));

/** Tells this browser's other tabs that the sign-out here was confirmed: they share the session that ended. */
export function announceSignOut() {
  const sender = channel();
  sender?.postMessage(SIGNED_OUT);
  sender?.close();
}

/**
 * A tab left open on the dashboard goes back to sign-in the moment another tab signs out, without waiting for a
 * request of its own to be refused: until then it would go on showing what it had already fetched.
 */
export function useSignOutElsewhere() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const receiver = channel();
    if (receiver === null) return undefined;
    receiver.onmessage = (message) => {
      if (message.data !== SIGNED_OUT) return;
      void queryClient.cancelQueries();
      rememberCsrfToken(null);
      queryClient.setQueryData(SESSION_QUERY_KEY, null);
    };
    return () => receiver.close();
  }, [queryClient]);
}

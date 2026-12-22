import { copyText } from "@/lib/clipboard";

/** What became of a share. Only "shared" and "copied" got the message out;
 *  "cancelled" means the person closed the share sheet, which is not a failure
 *  and not a send — the caller must not treat it as either. */
export type ShareOutcome = "shared" | "copied" | "cancelled" | "failed";

/**
 * Hand a message to the group chat.
 *
 * On a phone this is the system share sheet, where LINE already is. Everywhere
 * else it is a copy: desktop browsers that do have `navigator.share` open the
 * operating system's own dialog, which offers mail and Bluetooth and not the
 * chat window sitting right next to the browser.
 *
 * Text only, with any link inside it. Passing `url` separately lets each target
 * decide what to keep, and several keep the link and drop the sentence.
 *
 * Call it straight from the tap: `navigator.share` needs the user's gesture.
 */
export async function shareText(text: string): Promise<ShareOutcome> {
  const onPhone = window.matchMedia("(pointer: coarse)").matches;
  if (onPhone && typeof navigator.share === "function") {
    try {
      await navigator.share({ text });
      return "shared";
    } catch (e) {
      // AbortError: closed the sheet. InvalidStateError: a sheet is already open
      // (a double tap). Anything else is a sheet that never opened — some
      // in-app browsers expose the API and refuse it — so fall through and copy.
      const name = e instanceof DOMException ? e.name : "";
      if (name === "AbortError" || name === "InvalidStateError")
        return "cancelled";
    }
  }
  return (await copyText(text)) ? "copied" : "failed";
}

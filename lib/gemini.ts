import { isMusicLink } from "./music";

// This catches common accidental disclosures. It cannot recognize every kind of personal text.
const SENSITIVE_CHAT =
  /[A-Z\d._%+-]+@[A-Z\d.-]+\.[A-Z]{2,}|(?:\+\d{1,3}[ .-]?)?(?:\d[ .()-]?){10,}|\b(?:bearer\s+[\w.-]+|(?:AIza|sk[-_]|sb_secret_|eyJhbGci)[\w.-]{12,}|(?:password|contrase(?:ñ|n)a|api[ _-]?key|token|c[ée]dula)\s*[:=]\s*\S+)|-----BEGIN [A-Z ]*PRIVATE KEY/iu;

export function shareableChatText(text: string): boolean {
  const rest = text.replace(/https:\/\/music\.apple\.com\/[^\s<>"“”']+/g, (link) => {
    const value = link.replace(/[.,;)]+$/, "");
    if (!isMusicLink(value)) return link;
    const url = new URL(value);
    const paramsArePublic = [...url.searchParams].every(([key, param]) =>
      key === "i"
        ? /^\d{1,16}$/.test(param)
        : key === "l"
          ? /^[a-z]{2,3}(?:-[a-z]{2,4}){0,2}$/i.test(param)
          : key === "ls" && param === "1",
    );
    return !url.hash && paramsArePublic ? "" : link;
  });
  return !SENSITIVE_CHAT.test(rest) && !/https?:\/\/|\bwww\./iu.test(rest);
}

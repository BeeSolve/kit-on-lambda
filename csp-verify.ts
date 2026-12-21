import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type CspRule =
  | "inline-style-attribute"
  | "inline-event-handler"
  | "javascript-url"
  | "inline-script-unprotected"
  | "inline-style-unprotected"
  | "unsafe-csp-source";

export interface CspViolation {
  file: string;
  line: number;
  rule: CspRule;
  /** The offending markup, collapsed to one line and cut to about 120 characters. */
  snippet: string;
}

const attributesPattern = String.raw`(?:"[^"]*"|'[^']*'|[^'">])*`;
const blockPattern = new RegExp(
  String.raw`<!--[\s\S]*?-->|<(script|style)\b(${attributesPattern})>([\s\S]*?)</\1\s*>`,
  "gi",
);
const tagPattern = new RegExp(String.raw`<([a-zA-Z][^\s/>]*)(${attributesPattern})>`, "g");
const attributePattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const textareaPattern = new RegExp(
  String.raw`(<textarea\b${attributesPattern}>)([\s\S]*?)(?=</textarea\s*>|$)`,
  "gi",
);
const srcdocPattern = /\bsrcdoc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const metaPattern = /<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const urlAttributes = new Set(["href", "src", "action", "formaction", "xlink:href", "data"]);
const dataScriptTypes = /^(application\/(ld\+)?json|text\/(plain|template))/i;
const unsafeKeywords = new Set(["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "*"]);
const wildcardSchemes = new Set(["https:", "http:"]);
const dataScriptDirectives = new Set(["script-src", "script-src-elem"]);

/**
 * Scan the `.html` files below `directories` and the listed `files` for markup
 * that a strict Content Security Policy blocks or that weakens it. Precompressed
 * `.br` and `.gz` copies are ignored because they only mirror the `.html` files.
 *
 * Dynamically rendered pages are not in the build output, so pass the SvelteKit
 * app and error templates as `files`. Missing files are skipped.
 */
export async function verifyCsp(props: {
  directories: Array<string>;
  files?: Array<string>;
}): Promise<Array<CspViolation>> {
  const violations: Array<CspViolation> = [];
  for (const file of props.files ?? []) {
    if (!existsSync(file)) continue;
    violations.push(...checkHtml({ file, html: readFileSync(file, "utf8") }));
  }
  for (const directory of props.directories) {
    for (const file of listHtmlFiles(directory)) {
      violations.push(...checkHtml({ file, html: readFileSync(file, "utf8") }));
    }
  }
  return violations;
}

/**
 * Format `violations`. In `fail` mode throw an error that lists all of them,
 * in `warn` mode send the same text to `log.warn`.
 */
export function reportViolations(props: {
  violations: Array<CspViolation>;
  mode: "fail" | "warn";
  log: { warn: (message: string) => void };
}): void {
  const { violations, mode, log } = props;
  if (violations.length === 0) return;

  const lines = violations.map((v) => `  ${v.file}:${v.line} ${v.rule} ${v.snippet}`);
  const message = `Found ${violations.length} Content Security Policy violation(s) in the build output:\n${lines.join("\n")}`;

  if (mode === "fail") {
    throw new Error(`${message}\nFix them, or set csp.mode to "warn" in the adapter options.`);
  }
  log.warn(message);
}

function listHtmlFiles(directory: string): Array<string> {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: Array<string> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listHtmlFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".html")) files.push(path);
  }
  return files;
}

function checkHtml(props: { file: string; html: string }): Array<CspViolation> {
  const { file, html } = props;
  const violations: Array<CspViolation> = [];
  const add = (index: number, rule: CspRule, snippet: string) => {
    violations.push({
      file,
      line: html.slice(0, index).split("\n").length,
      rule,
      snippet: toSnippet(snippet),
    });
  };

  const policy = parsePolicy(html);
  for (const source of policy.unsafe) add(policy.index, "unsafe-csp-source", source);

  // Text that browsers do not parse as markup: `<textarea>` content and `srcdoc` values.
  const textRanges: Array<{ start: number; length: number }> = [];
  for (const match of html.matchAll(textareaPattern)) {
    const [, open = "", content = ""] = match;
    textRanges.push({ start: match.index + open.length, length: content.length });
  }
  for (const match of html.matchAll(srcdocPattern)) {
    const value = match[1] ?? match[2] ?? "";
    textRanges.push({
      start: match.index + match[0].length - value.length - 1,
      length: value.length,
    });
  }

  // Blank out comments and script/style bodies so their text is not scanned as markup.
  let markup = html;
  for (const range of textRanges) markup = blank({ markup, ...range });
  for (const match of html.matchAll(blockPattern)) {
    const [whole, element, attributes = "", body = ""] = match;
    const start = match.index;
    if (textRanges.some((range) => start >= range.start && start < range.start + range.length)) {
      continue;
    }
    markup = blank({ markup, start, length: whole.length });
    if (element == null) continue;

    const attrs = parseAttributes(attributes);
    if (element.toLowerCase() === "script") {
      if (attrs.has("src")) continue;
      const type = attrs.get("type");
      if (type != null && dataScriptTypes.test(type)) continue;
      if (!isProtected({ attrs, body, policy, directives: scriptDirectives })) {
        add(start, "inline-script-unprotected", whole);
      }
    } else if (!isProtected({ attrs, body, policy, directives: styleDirectives })) {
      add(start, "inline-style-unprotected", whole);
    }
  }

  for (const match of markup.matchAll(tagPattern)) {
    const [whole, , attributes = ""] = match;
    for (const [name, value] of parseAttributes(attributes)) {
      if (name === "style") {
        add(match.index, "inline-style-attribute", whole);
      } else if (/^on./.test(name)) {
        add(match.index, "inline-event-handler", whole);
      } else if (urlAttributes.has(name) && isJavascriptUrl(value)) {
        add(match.index, "javascript-url", whole);
      }
    }
  }

  return violations.sort((a, b) => a.line - b.line);
}

const scriptDirectives = ["script-src-elem", "script-src", "default-src"];
const styleDirectives = ["style-src-elem", "style-src", "default-src"];

function isProtected(props: {
  attrs: Map<string, string>;
  body: string;
  policy: Policy;
  directives: Array<string>;
}): boolean {
  const { attrs, body, policy, directives } = props;
  if ((attrs.get("nonce") ?? "") !== "") return true;

  const effective = directives.find((name) => policy.directives.has(name));
  if (effective == null) return false;

  const sources = policy.directives.get(effective) ?? [];
  return sources.some((source) => {
    const hash = /^'(sha(?:256|384|512))-([^']+)'$/.exec(source);
    if (hash == null) return false;
    return (
      createHash(hash[1] ?? "sha256")
        .update(body)
        .digest("base64") === hash[2]
    );
  });
}

interface Policy {
  /** Offset of the meta tag in the file, 0 when there is none. */
  index: number;
  directives: Map<string, Array<string>>;
  unsafe: Array<string>;
}

function parsePolicy(html: string): Policy {
  const policy: Policy = { index: 0, directives: new Map(), unsafe: [] };

  for (const match of html.matchAll(metaPattern)) {
    const attrs = parseAttributes(match[0]);
    if (attrs.get("http-equiv")?.toLowerCase() !== "content-security-policy") continue;

    policy.index = match.index;
    const content = decodeEntities(attrs.get("content") ?? "");
    for (const part of content.split(";")) {
      const [name, ...sources] = part.trim().split(/\s+/);
      if (name == null || name === "") continue;

      const key = name.toLowerCase();
      policy.directives.set(key, [...(policy.directives.get(key) ?? []), ...sources]);
      for (const source of sources) {
        if (unsafeKeywords.has(source.toLowerCase()) || wildcardSchemes.has(source.toLowerCase())) {
          policy.unsafe.push(`${key} ${source}`);
        } else if (dataScriptDirectives.has(key) && source.toLowerCase() === "data:") {
          policy.unsafe.push(`${key} ${source}`);
        }
      }
    }
  }

  return policy;
}

function parseAttributes(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  // Skip the tag name if the text starts with a full tag.
  const input = text.replace(/^<[^\s/>]+/, "");
  for (const match of input.matchAll(attributePattern)) {
    const name = match[1]?.toLowerCase();
    if (name == null || attrs.has(name)) continue;
    attrs.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

function blank(props: { markup: string; start: number; length: number }): string {
  const { markup, start, length } = props;
  const region = markup.slice(start, start + length).replace(/[^\n]/g, " ");
  return markup.slice(0, start) + region + markup.slice(start + length);
}

/**
 * Browsers decode character references and drop tab, newline and carriage return
 * inside URLs, so `&#106;avascript:` and `java&#9;script:` are still `javascript:` URLs.
 */
function isJavascriptUrl(value: string): boolean {
  return /^\s*javascript:/i.test(decodeEntities(value).replace(/[\t\n\r]/g, ""));
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d{1,7});/g, (whole, code: string) => fromCodePoint(Number(code), whole))
    .replace(/&#[xX]([0-9a-fA-F]{1,6});/g, (whole, code: string) =>
      fromCodePoint(Number.parseInt(code, 16), whole),
    )
    .replaceAll("&Tab;", "\t")
    .replaceAll("&NewLine;", "\n")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function fromCodePoint(code: number, fallback: string): string {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
}

function toSnippet(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

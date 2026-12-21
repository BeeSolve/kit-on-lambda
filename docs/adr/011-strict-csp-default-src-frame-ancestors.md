# ADR 011: `default-src 'self'` and a `frameAncestors` option in `strictCsp()`

## Status

Accepted

## Context

`strictCsp()` (ADR 008) sets `script-src`, `style-src`, `img-src`, `font-src`,
`connect-src`, `object-src`, `base-uri`, `form-action` and `frame-ancestors`, and no
`default-src`. A fetch directive that is not set and has no `default-src` to fall back to
allows every source. `frame-src`, `media-src`, `worker-src` and `manifest-src` were
therefore unrestricted, so apps that wanted a fully strict policy had to add `self` for
each of them by hand.

`frame-ancestors` was fixed to `'self'`. Apps that must never be framed had no way to
send `'none'`, and apps embedded by a known parent had no way to allow it.

## Decision

1. **`default-src 'self'` in the SvelteKit policy.** It covers every fetch directive the
   preset does not set. Apps add sources per directive as before.
2. **`default-src` stays out of the header policy.** The header carries only the
   directives a `<meta>` tag ignores. A `default-src` in the header would also act as the
   fallback for `script-src` and `style-src` there, and the hashes of prerendered pages
   live only in the `<meta>` tag, so it would block their inline code.
3. **A `frameAncestors` option, default `["self"]`.** It sets `frame-ancestors` in both the
   SvelteKit policy and `headers.value`, so dynamic and prerendered pages agree. `["none"]`
   forbids framing. `none` combined with other sources and an empty list throw, and `*`
   throws unless `allowUnsafe` is set, like `sources`.

## Rationale

### 1. Strict by default

A preset called `strictCsp` that leaves four fetch directives open does not match its
name. `default-src 'self'` closes them with one directive, and later fetch directives
added by browsers are covered too.

### 2. Same spelling as `sources`

`frameAncestors` takes the same source list as `sources`, with SvelteKit keyword spelling
(`self`, `none`). The header value quotes the keywords. No new type is needed.

## Consequences

- Apps that load frames, media, workers or a web manifest from another origin without
  listing it in `sources` now get those requests blocked, and must add the source.
- Apps that set the four directives to `self` themselves can drop that code.
- `frame-ancestors 'none'` is available without a custom response headers policy.

## Alternatives Considered

### Set `frame-src`, `media-src`, `worker-src` and `manifest-src` to `self`

Covers the same four directives, but not fetch directives the preset does not know
about, and adds four entries to every policy instead of one.

### A `frameAncestors: "none" | "self"` union

Simpler, but cannot allow a known parent, which is the other common case.

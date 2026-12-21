---
"kit-on-lambda": minor
---

`strictCsp()` now sets `default-src 'self'`. Before, `frame-src`, `media-src`, `worker-src` and `manifest-src` were not set and allowed every source. They now fall back to your origin.

**Check before upgrading:** if your app embeds an iframe, plays audio or video, starts a worker or loads a web manifest from another origin, add that origin to `sources`. Otherwise the browser blocks it. For example:

```ts
strictCsp({ sources: { "frame-src": ["https://player.example.com"] } });
```

Apps that only load these from their own origin need no change. The header policy (`headers.value`) is unchanged and still leaves out `default-src`, because the hashes of prerendered pages live only in the `<meta>` tag.

New `frameAncestors` option, default `["self"]`, which keeps the previous behavior. Pass `["none"]` to forbid framing or list the parents that may embed the app. It sets `frame-ancestors` in both the SvelteKit policy and `headers.value`. An empty list, `none` combined with other sources, and `*` without `allowUnsafe` throw.

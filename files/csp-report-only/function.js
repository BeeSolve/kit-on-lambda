import cf from "cloudfront";

// Adds a Content-Security-Policy-Report-Only header to prerendered pages. The base policy and
// the per page hashes come from the key value store written by the sync custom resource.
// Every failure leaves the response unchanged.
var kvs = cf.kvs();

function quote(list) {
  return list
    .split(" ")
    .filter(Boolean)
    .map(function (hash) {
      return "'" + hash + "'";
    })
    .join(" ");
}

function merge(base, directive, extra) {
  if (!extra) {
    return base;
  }
  var found = false;
  var parts = base.split(";").map(function (part) {
    var trimmed = part.trim();
    if (trimmed === directive || trimmed.indexOf(directive + " ") === 0) {
      found = true;
      return trimmed + " " + extra;
    }
    return trimmed;
  });
  if (!found) {
    parts.push(directive + " " + extra);
  }
  return parts.filter(Boolean).join("; ");
}

async function read(key) {
  try {
    return await kvs.get(key);
    // oxlint-disable-next-line no-unused-vars -- CloudFront Functions need a catch binding
  } catch (error) {
    return undefined;
  }
}

// oxlint-disable-next-line no-unused-vars -- called by CloudFront
async function handler(event) {
  var response = event.response;
  try {
    if ((await read("__flag")) !== "on") {
      return response;
    }
    var uri = event.request.uri;
    var allow = await read("__allow");
    if (allow) {
      var prefixes = JSON.parse(allow);
      var allowed = false;
      for (var i = 0; i < prefixes.length; i++) {
        if (uri.indexOf(prefixes[i]) === 0) {
          allowed = true;
          break;
        }
      }
      if (!allowed) {
        return response;
      }
    }
    var page = await read(uri);
    if (page === undefined) {
      return response;
    }
    var base = await read("__base");
    if (base === undefined) {
      return response;
    }
    var split = page.split("|");
    var policy = merge(
      merge(base, "script-src", quote(split[0] || "")),
      "style-src",
      quote(split[1] || ""),
    );
    response.headers["content-security-policy-report-only"] = { value: policy };
    // oxlint-disable-next-line no-unused-vars -- CloudFront Functions need a catch binding
  } catch (error) {
    // fail open
  }
  return response;
}

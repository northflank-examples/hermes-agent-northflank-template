// Updates ARG HERMES_VERSION in the Dockerfile to the latest stable Hermes
// Agent image. "Stable" is the image Docker Hub's `stable` tag points to,
// resolved to its vX.Y.Z tag by digest. Never downgrades.
//
// VERSION=vX.Y.Z pins a specific tag instead (it must exist on Docker Hub).
// Writes current/latest/changed to $GITHUB_OUTPUT when set.

import fs from "node:fs";

const REPO = "nousresearch/hermes-agent";
const HUB = `https://hub.docker.com/v2/repositories/${REPO}/tags`;
const DOCKERFILE = "Dockerfile";
const ARG_RE = /^ARG HERMES_VERSION=(\S+)$/m;
const SEMVER_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

async function getJson(url) {
  const res = await fetch(url, { headers: { "user-agent": "hermes-northflank-template-bot" } });
  if (!res.ok) throw new Error(`GET ${url}: ${res.status} ${await res.text()}`);
  return res.json();
}

function compare(a, b) {
  const pa = a.match(SEMVER_RE).slice(1).map(Number);
  const pb = b.match(SEMVER_RE).slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

async function latestStable() {
  const stable = await getJson(`${HUB}/stable`);
  let url = `${HUB}?page_size=100&ordering=last_updated`;
  for (let page = 0; url && page < 5; page++) {
    const data = await getJson(url);
    const match = data.results.find((t) => SEMVER_RE.test(t.name) && t.digest === stable.digest);
    if (match) return match.name;
    url = data.next;
  }
  throw new Error(`No vX.Y.Z tag shares the digest of ${REPO}:stable (${stable.digest})`);
}

async function main() {
  const pinned = (process.env.VERSION || "").trim();
  if (pinned && !SEMVER_RE.test(pinned)) throw new Error(`VERSION must look like v1.2.3, got "${pinned}"`);
  if (pinned) await getJson(`${HUB}/${pinned}`); // throws if the tag doesn't exist

  const dockerfile = fs.readFileSync(DOCKERFILE, "utf8");
  const current = dockerfile.match(ARG_RE)?.[1];
  if (!current || !SEMVER_RE.test(current)) throw new Error("Could not parse ARG HERMES_VERSION in the Dockerfile");

  const latest = pinned || (await latestStable());
  const changed = latest !== current && (pinned || compare(latest, current) > 0);
  console.log(`current=${current} latest=${latest} changed=${Boolean(changed)}`);

  if (changed) {
    fs.writeFileSync(DOCKERFILE, dockerfile.replace(ARG_RE, `ARG HERMES_VERSION=${latest}`));
    console.log(`Updated ${DOCKERFILE} to ${latest}`);
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `current=${current}\nlatest=${latest}\nchanged=${Boolean(changed)}\n`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

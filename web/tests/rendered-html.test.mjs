import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function render(pathname = "/") {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(
    new Request(`http://localhost${pathname}`, { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

test("server-renders the desktop plant workbench", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("permissions-policy") ?? "", /bluetooth=\(self\)/);

  const html = await response.text();
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>Plant Sensing Workspace<\/title>/);
  assert.match(html, /aria-label="Workspace navigation"/);
  assert.match(html, /Connect ESP32/);
  assert.match(html, /Right now, I feel/);
  assert.match(html, /aria-label="Plant Assistant"/);
  assert.doesNotMatch(html, /Your site is taking shape|Codex is working|react-loading-skeleton/);
});

test("keeps secrets server-only and removes the starter preview", async () => {
  const [page, layout, workspace, packageJson] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/plant-workspace.tsx", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);

  assert.match(page, /<PlantWorkspace \/>/);
  assert.match(layout, /lang="en"/);
  assert.match(workspace, /new PlantBluetoothController/);
  assert.match(workspace, /runPlantChat/);
  assert.match(workspace, /QwenRealtimeController/);
  assert.doesNotMatch(workspace, /PLANTTALK_CHAT_API_KEY|PLANTTALK_REALTIME_API_KEY|DASHSCOPE_API_KEY/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
});

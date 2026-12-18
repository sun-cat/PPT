import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  MAX_SCENE_TEMPLATES,
  findDuplicateSceneTemplateIds,
  sceneTemplateStoreMetadata,
} from "../public/scene-template-store.js";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
const tools = await readFile(new URL("../public/tools.js", import.meta.url), "utf8");
const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");

test("同名图片出现两份或三份时只保留最近保存的一份，不受显示名与列表排序影响", () => {
  const summaries = [
    { id: "a-old", fileName: "2.jpg", name: "重命名场景", updatedAt: 1 },
    { id: "b-new", fileName: "10.png", name: "10", updatedAt: 5 },
    { id: "a-new", fileName: "2.jpg", name: "2", updatedAt: 4 },
    { id: "a-middle", fileName: "2.jpg", name: "2", updatedAt: 3 },
    { id: "b-old", fileName: "10.png", name: "10", updatedAt: 2 },
    { id: "unique", fileName: "200.jpg", name: "2", updatedAt: 6 },
  ];
  const original = structuredClone(summaries);
  const deleted = findDuplicateSceneTemplateIds(summaries);
  assert.deepEqual(new Set(deleted), new Set(["a-old", "a-middle", "b-old"]));
  assert.deepEqual(summaries, original);
  assert.deepEqual(findDuplicateSceneTemplateIds(summaries.filter((item) => !deleted.includes(item.id))), []);
});

test("不误删不同扩展名、缺少原文件名或没有重复的场景", () => {
  assert.deepEqual(findDuplicateSceneTemplateIds([]), []);
  assert.deepEqual(findDuplicateSceneTemplateIds([
    { id: "a", fileName: "1.jpg", name: "1" },
    { id: "b", fileName: "1.png", name: "1" },
    { id: "c", name: "1" },
    { id: "d", name: "1" },
  ]), []);
  assert.deepEqual(findDuplicateSceneTemplateIds([
    { id: "a", fileName: "1.jpg", updatedAt: 1 },
    { id: "b", fileName: "1.jpg", updatedAt: 1 },
    { id: "c", fileName: "1.jpg", updatedAt: 1 },
  ]), ["b", "c"]);
});

test("常用场景使用独立 IndexedDB 存放原图和轻量摘要", () => {
  assert.equal(sceneTemplateStoreMetadata.databaseName, "mini-hanghai-scene-templates-v1");
  assert.equal(sceneTemplateStoreMetadata.templateStore, "templates");
  assert.equal(sceneTemplateStoreMetadata.summaryStore, "summaries");
  assert.equal(MAX_SCENE_TEMPLATES, 200);
});

test("场景换图页提供保存 使用 重命名和删除入口", () => {
  assert.match(server, /\["\/scene-template-store\.js"/);
  assert.match(html, /id="sceneTemplateName"/);
  assert.match(html, /id="saveSceneTemplateButton"/);
  assert.match(html, /id="sceneTemplateList"/);
  assert.match(tools, /data-template-action/);
  assert.match(tools, /useSceneTemplate/);
  assert.match(tools, /startSceneTemplateRename/);
  assert.match(tools, /commitSceneTemplateRename/);
  assert.match(tools, /removeStoredSceneTemplate/);
});

test("常用场景列表达到可视高度后提供纵向滚动", () => {
  assert.match(html, /id="sceneTemplateCount"[^>]*>0 \/ 200</);
  assert.match(html, /最多 200 个/);
  assert.match(styles, /\.scene-template-list\s*\{[^}]*max-height:\s*420px;[^}]*overflow-y:\s*auto;/s);
});

test("模板保存背景图 四点定位和画面贴合设置", () => {
  assert.match(tools, /imageBlob/);
  assert.match(tools, /points: perspectiveState\.points\.map/);
  assert.match(tools, /options: perspectiveOptions\(\)/);
  assert.match(tools, /applySceneTemplateOptions/);
  assert.match(tools, /window\.confirm/);
});

test("旧模板会迁移为不黑边也不裁切的完整贴满模式", () => {
  assert.match(html, /value="warp" selected>完整贴满（推荐，不裁切）/);
  assert.match(tools, /fitModeVersion: 3/);
  assert.match(tools, /legacyFitMigrated/);
  assert.match(tools, /自动切换为“完整贴满”/);
});

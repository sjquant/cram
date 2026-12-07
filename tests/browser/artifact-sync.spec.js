const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const os = require("node:os");

const ROOT = path.resolve(__dirname, "../..");
const DECK_PATH = path.join(ROOT, "fixtures/valid/basic-only.json");
const DECK = JSON.parse(fs.readFileSync(DECK_PATH, "utf8"));
const DOCUMENT_PATH = `data/users/viewer-1/${DECK.id}`;
const SESSION_KEY = `fc:${DECK.id}:session`;
const GRADES_KEY = `fc:${DECK.id}:v1`;
const WARNING = "Progress could not be synced. It may be lost when you close the browser.";
let previewDirectory;
let playerUrl;

test.beforeAll(() => {
  previewDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "cram-sync-tests-"));
  const output = path.join(previewDirectory, "player.html");
  execFileSync("python3", [path.join(ROOT, "skills/cram/scripts/render.py"), DECK_PATH, "-o", output]);
  playerUrl = pathToFileURL(output).href;
});

test.afterAll(() => {
  fs.rmSync(previewDirectory, { recursive: true, force: true });
});

test("restores place, grades, and theme from the artifact database after browser storage is lost", async ({ page }) => {
  // Given: a published artifact where the learner picked a theme and graded the first card.
  const database = await openArtifact(page);
  await page.getByTestId("settings-toggle").click();
  await page.getByTestId("theme-select").selectOption("sprint");
  await answerFirstCard(page);
  await expectSaved(database, { "cram:theme": "sprint", [SESSION_KEY]: expect.stringContaining('"index":1') });

  // When: the browser drops its storage and the artifact is opened again.
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // Then: the learner continues from the same card with the same grade and theme.
  await expect(page.getByTestId("card-prompt")).toHaveText(DECK.cards[1].prompt);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "sprint");
  await expect(page.getByTestId("theme-select")).toHaveValue("sprint");
  await page.getByTestId("previous-card").click();
  await expect(page.getByTestId("grade-known")).toHaveAttribute("aria-pressed", "true");
});

test("takes newer database progress even if a setting changes while it loads", async ({ page }) => {
  // Given: a synced browser, and a newer theme saved from another device.
  const database = await openArtifact(page);
  await answerFirstCard(page);
  await expectSaved(database, { [SESSION_KEY]: expect.stringContaining('"index":1') });
  const { savedAt, values } = database.documents.get(DOCUMENT_PATH);
  const newer = { savedAt: savedAt + 1, values: { ...values, "cram:theme": "focus" } };
  let finishReading;
  database.get = () => new Promise((resolve) => { finishReading = () => resolve(newer); });
  await page.reload();

  // When: the learner picks a theme before the database answers.
  await page.getByTestId("settings-toggle").click();
  await page.getByTestId("theme-select").selectOption("sprint");
  await expect.poll(() => typeof finishReading).toBe("function");
  finishReading();

  // Then: the newer saved theme and place are shown.
  await expect(page.getByTestId("card-prompt")).toHaveText(DECK.cards[1].prompt);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "focus");
});

test("uploads grades kept only in a browser after a blank visit elsewhere", async ({ page }) => {
  // Given: a visit that studied nothing.
  const database = await openArtifact(page);
  await expect(page.getByTestId("card-prompt")).toHaveText(DECK.cards[0].prompt);

  // When: a browser holding never-synced grades opens the artifact.
  await page.evaluate(([key, id]) => {
    localStorage.clear();
    localStorage.setItem(key, JSON.stringify({ [id]: "known" }));
  }, [GRADES_KEY, DECK.cards[0].id]);
  await page.reload();

  // Then: those grades are kept and saved to the database.
  await expectSaved(database, { [GRADES_KEY]: expect.stringContaining("known") });
  await expect(page.getByTestId("grade-known")).toHaveAttribute("aria-pressed", "true");
});

test("keeps warning after a rejected save and uploads that progress on the next visit", async ({ page }) => {
  // Given: synced progress, then a database that rejects writes, as for an oversized document.
  const database = await openArtifact(page);
  await answerFirstCard(page);
  await expectSaved(database, { [SESSION_KEY]: expect.stringContaining('"index":1') });
  const accept = database.set;
  let rejectedWrites = 0;
  database.set = () => {
    rejectedWrites += 1;
    throw new Error("invalid_argument");
  };

  // When: the learner answers a card and moves on.
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("grade-missed").click();
  await expect(page.locator("#player-status")).toHaveText(WARNING);
  await page.getByTestId("previous-card").click();

  // Then: the warning stays without further writes, and the next visit sends the answer.
  await expect(page.locator("#player-status")).toHaveText(WARNING);
  expect(rejectedWrites).toBe(1);
  database.set = accept;
  await page.reload();
  await expectSaved(database, { [GRADES_KEY]: expect.stringContaining("missed") });
});

test("retries a save that meets a temporarily unavailable database", async ({ page }) => {
  // Given: a database that is unavailable for one write.
  const database = await openArtifact(page);
  const accept = database.set;
  database.set = () => {
    database.set = accept;
    throw new Error("unavailable");
  };

  // When: the learner grades a card and does nothing else.
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("grade-known").click();

  // Then: the grade still reaches the database.
  await expectSaved(database, { [GRADES_KEY]: expect.stringContaining("known") });
});

test("keeps saved progress when a visit cannot read the database", async ({ page }) => {
  // Given: saved progress, empty browser storage, and a database that cannot be read.
  const database = await openArtifact(page);
  await answerFirstCard(page);
  await expectSaved(database, { [SESSION_KEY]: expect.stringContaining('"index":1') });
  const read = database.get;
  database.get = () => { throw new Error("unavailable"); };
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator("#player-status")).toHaveText(WARNING);
  await page.getByTestId("next-card").click();
  await expect(page.locator("#player-status")).toHaveText(WARNING);

  // When: the database is readable again on the next visit.
  database.get = read;
  await page.reload();

  // Then: the earlier progress is still there.
  await expect(page.getByTestId("card-prompt")).toHaveText(DECK.cards[1].prompt);
  await expect(page.getByTestId("progress-label")).toHaveText(`Card 2 of ${DECK.cards.length}`);
});

test("keeps progress in browser storage when the artifact has no database", async ({ page }) => {
  // Given: an artifact published without the database capability.
  await page.addInitScript(() => { window.claude = { use: async () => null }; });
  await page.goto(playerUrl);
  await answerFirstCard(page);

  // When: the learner reloads.
  await page.reload();

  // Then: the place is restored without any sync warning.
  await expect(page.getByTestId("card-prompt")).toHaveText(DECK.cards[1].prompt);
  await expect(page.locator("#player-status")).not.toHaveText(WARNING);
});

// Opens the player with a stand-in artifact runtime whose documents outlive reloads.
async function openArtifact(page) {
  const documents = new Map();
  const database = {
    documents,
    get: (documentPath) => documents.get(documentPath),
    set: (documentPath, data) => { documents.set(documentPath, data); },
  };
  await page.exposeFunction("databaseGet", (documentPath) => database.get(documentPath));
  await page.exposeFunction("databaseSet", (documentPath, data) => database.set(documentPath, data));
  await page.addInitScript(() => {
    const db = {
      doc: (documentPath) => ({
        get: async () => {
          const data = await window.databaseGet(documentPath);
          return { data: () => data };
        },
        set: (data) => window.databaseSet(documentPath, data)
          .catch((error) => Promise.reject({ code: error.message })),
      }),
    };
    const capabilities = { db, user: { id: async () => "viewer-1" } };
    window.claude = { use: async (name) => capabilities[name] };
  });
  await page.goto(playerUrl);
  return database;
}

async function answerFirstCard(page) {
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("grade-known").click();
  await page.getByTestId("next-card").click();
}

function expectSaved(database, values) {
  return expect.poll(() => database.documents.get(DOCUMENT_PATH)).toMatchObject({ values });
}

/**
 * Optional integration test: pictures of Google Flow, from the command to the file, in a real browser without a window.
 * The page is made up (flow-site.mjs), the selectors are those of the real one. No account is used.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bench, png } from './flow-site.mjs';

test('pictures of Flow', { timeout: 300_000 }, async (t) => {
  const { site, outputDir, state, cli, step, close } = await bench('image');
  const { generate } = await import('../dist/runner.js');
  const { FlowMemory } = await import('../dist/providers/flow-state.js');
  const picture = (prompt, more = {}) => generate({ provider: 'flow', allowFallback: false }, { prompt, outputDir, ...more });
  const size = ({ images }) => images.map(({ width, height }) => `${width}x${height}`).join();
  /** The last request, without what is new every time. */
  const last = () => {
    const { request, project, ...wish } = site.made.at(-1);
    assert.equal(project, site.projects.find((p) => p.name === 'web-image-bridge').id);
    return wish;
  };

  try {
    await step(t, 'nobody is signed in: that is said, and nothing is sent', async () => {
      site.signedIn = false;
      await assert.rejects(picture('a red boat'), { code: 'AUTH_REQUIRED', charged: 'no' });
      const { out, err } = await cli('status', '--check', '-P', 'flow', '--json');
      const { login, fix, flow } = JSON.parse(out || err);
      assert.deepEqual([login, flow.credits], [{ flow: 'logged_out' }, undefined]);
      assert.match(fix, /login -P flow/);
      site.signedIn = true;
    });

    await step(t, 'the first picture: a project is made, and every option that is left from before is set right', async () => {
      // Somebody else's projects are never touched. The site shows its news as soon as the page is there.
      site.addProject('12月 24 - 09:00').cards = [];
      site.quirks = { news: true, draft: 'something that was typed before' };
      const { out, err, code } = await cli('gen', '-P', 'flow', '-p', 'a red boat', '-o', outputDir, '-f', 'boat', '--json');
      assert.equal(code, 0, err);
      const result = JSON.parse(out);
      assert.deepEqual([result.actualProvider, result.savedFiles, size(result)], ['flow', [path.join(outputDir, 'boat.png')], '1376x768']);
      assert.ok(fs.readFileSync(result.savedFiles[0]).equals(png(1376, 768, 1)));
      assert.deepEqual(last(), { kind: 'image', ratio: '16:9', model: 'Nano Banana 3', size: '1K', count: 1, prompt: 'a red boat', files: [] });
      assert.deepEqual([site.made.length, site.created, site.renamed, site.files], [1, 1, ['web-image-bridge'], ['1K']]);
      assert.equal(JSON.parse(fs.readFileSync(state, 'utf-8')).projectUrl, `${site.origin}/project/${site.projects[0].id}`);
    });

    await step(t, 'two pictures from two others, large and very wide; what hung on the prompt before is taken off', async () => {
      site.quirks = { leftover: true };
      const refs = [1, 2].map((n) => path.join(outputDir, `my secret name ${n}.png`));
      refs.forEach((file, i) => fs.writeFileSync(file, png(300 + i, 200, 90 + i)));
      const prompt = 'Two boats:\n\n"red" & <blue>, 50 % 纸船 🚤\nno @text';
      const result = await picture(prompt, { referenceImages: refs, resolution: '2k', aspectRatio: '1:8', count: 2, model: 'nano-banana-3' });
      assert.equal(size(result), '2752x1536,2752x1536');
      assert.deepEqual(site.uploads.map(({ body }) => body.equals(fs.readFileSync(refs[0])) ? 1 : body.equals(fs.readFileSync(refs[1])) ? 2 : 0), [1, 2]);
      assert.ok(site.uploads.every(({ name }) => /^wib-[0-9a-f]{10}\.png$/.test(name)), 'nobody learns what the files are called here');
      const { prompt: typed, files, ...wish } = last();
      assert.deepEqual([wish, files], [{ kind: 'image', ratio: '1:8', model: 'Nano Banana 3', size: '2K', count: 2 }, site.uploads.map((u) => u.id)]);
      assert.equal(typed.replace(/\s+/g, ' '), prompt.replace(/\s+/g, ' '));
      assert.deepEqual([site.made.length, site.rights, site.created], [2, ['once'], 1], 'the rights are confirmed once, not for ever');
    });

    await step(t, 'the site does not name its results: they are found by their prompt, among those of somebody else', async () => {
      const [project] = site.projects;
      // The same prompt has been used before. Somebody works in the project at the same time.
      const old = site.add(project, { prompt: 'a red boat', title: 'Red boat' });
      site.quirks = { noIds: true };
      site.onMake = () => site.add(project, { prompt: 'a cat', title: 'Cat', at: Date.now() + 300 });
      const result = await picture('a red boat');
      const [cat, mine] = project.cards;
      const seedOf = (file) => [cat, mine, old.id].find((id) => fs.readFileSync(file).equals(site.pictureOf(id)));
      assert.deepEqual(result.savedFiles.map(seedOf), [mine]);
      assert.equal(site.made.length, 3);
    });

    await step(t, 'others have moved it far down the list, where the page shows it only after scrolling', async () => {
      const [project] = site.projects;
      let mine;
      site.onMake = () => {
        [mine] = project.cards;
        for (let i = 0; i < 24; i++) site.add(project, { prompt: `another ${i}`, title: `Another ${i}`, at: Date.now() + 700 });
      };
      const result = await picture('a paper boat', { model: 'nano-banana-2.1' });
      assert.ok(fs.readFileSync(result.savedFiles[0]).equals(site.pictureOf(mine)));
      assert.deepEqual([last().model, last().size], ['Nano Banana 2.1', undefined], 'only one model has sizes to choose from');
    });

    await step(t, 'the download of the page fails: the picture comes from where the page shows it', async () => {
      Object.assign(site, { broken: true, quirks: { noHotbar: true } });
      const result = await picture('a green boat');
      assert.ok(fs.readFileSync(result.savedFiles[0]).equals(site.pictureOf(site.projects[0].cards[0])));
    });

    await step(t, 'the remembered project is gone: ours is found by its name, and no other one is made', async () => {
      await new FlowMemory().save({ projectUrl: `${site.origin}/project/gone` });
      await picture('a blue boat');
      assert.equal(last().prompt, 'a blue boat');
      assert.equal(site.created, 1);
    });

    await step(t, 'the page stays empty the first time: it is loaded again, and the picture is asked for once', async () => {
      const before = site.made.length;
      site.quirks = { blank: 1 };
      await picture('a boat in the fog');
      assert.deepEqual([site.quirks.blank, site.made.length], [0, before + 1]);
    });

    assert.ok(site.files.every((size) => !/paid/.test(size)), site.files.join());
  } finally {
    await close();
  }
});

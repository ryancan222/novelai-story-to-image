// ==UserScript==
// @name         NovelAI story to image
// @namespace    ryan-story-to-image
// @version      0.7.63
// @description  Your own copy of NovelAI story to image, to read and change. It never updates itself.
// @match        https://novelai.net/*
// @homepageURL  https://github.com/ryancan222/novelai-story-to-image
// @updateURL    none
// @downloadURL  none
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @grant        window.focus
// @connect      text.novelai.net
// @connect      raw.githubusercontent.com
// @connect      api.github.com
// The Danbooru tag list at the end is by DominikDoom (a1111-sd-webui-tagcomplete), MIT licence.
// ==/UserScript==

(function (TAG_DATA) {
  'use strict';

  // ---- Easy things to change ----
  const BUTTON_COLOUR = '#f5f3c2'; // the pale yellow on buttons
  const BUTTON_TEXT = '#13152c'; // the words and icons on those buttons
  const RING_COLOUR = '#ffe45c'; // the ring that spins while it drafts
  const QUIET_TIME = 2500; // how long NovelAI must stop writing before a draft starts, in thousandths of a second
  const PAUSE_TIME = 8000; // the same, when it stopped in the middle of a sentence
  const WORKING_WORDS = 'Making your picture'; // the small line on the image page

  // ---- Settings and page selectors ----
  const MY_COPY = true; // true in a copy for tinkering with, which never updates itself
  const VERSION = '0.7.63';
  const EDITOR = '.ProseMirror[contenteditable="true"]';
  const IMAGE_URL = 'https://novelai.net/image';
  const HOST_ID = 'story-to-image';
  // On a computer the story and image tabs can sit side by side in Split View, so neither may jump about.
  const DESKTOP = !/Android|Mobile/i.test(navigator.userAgent);
  const MAX_CHARS = 2000; // roughly 500 tokens, which also fits V4.5
  const SHORT_PASSAGE = 200; // shorter than this gets the text before it as well
  const MAX_TYPED = 60; // more new text than this at once wasn't typed
  const PENDING_LIFE = 10 * 60 * 1000;
  const TEXT_URL = 'https://text.novelai.net/oa/v1/completions';
  const TEXT_MODEL = 'glm-4-6';
  const RECENT_CHARS = 3000; // story just before the passage, which counts for more than the rest

  const page = document;
  // Violentmonkey can lose a setting around an update, so NovelAI's own storage in this browser holds a
  // second copy, and that copy is read first. The token and the story's text are never copied there.
  const COPIED = /^(?:style|artists?|me|meMode|read|mix|auto|generate|ban|instruction|framing|shuffle|keepOut|push|looksPush|shotPush|dropSpeech|folds|loop|payAlways|openerAt|filled|lastFilled|filledBoxes|kept|latest)$|^(?:outfits|outfitAt|ages|book|style|artists?):/;
  const copyOf = (key) => `story-to-image:${key}`;
  const store = (key, value) => {
    GM_setValue(key, value);
    if (COPIED.test(key)) try { localStorage.setItem(copyOf(key), JSON.stringify(value)); } catch { /* full or switched off */ }
  };
  const load = (key, other) => {
    if (!COPIED.test(key)) return GM_getValue(key, other);
    try {
      const copy = localStorage.getItem(copyOf(key));
      if (copy !== null) return JSON.parse(copy);
      const kept = GM_getValue(key);
      if (kept !== undefined) localStorage.setItem(copyOf(key), JSON.stringify(kept));
    } catch { /* full or switched off */ }
    return GM_getValue(key, other);
  };
  // Violentmonkey also runs this in frames. A tab opens a tiny hidden one to see which version it
  // would get now, so all a frame does is report its number.
  const newer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0;
  // Kept in two places, and either can miss an update, so go by whichever is newer.
  const newestSeen = () => {
    const [copy, kept] = [load('latest', ''), GM_getValue('latest', '')];
    return newer(kept, copy) ? kept : copy;
  };
  const PROBE = 'story-to-image-probe';
  if (window.top !== window.self) {
    try { sessionStorage.setItem(PROBE, VERSION); } catch { /* not our tab's storage */ }
    if (newer(VERSION, newestSeen())) store('latest', VERSION);
    return;
  }
  const on = (target, type, action, early) => target.addEventListener(type, action, early);
  const copyText = (text) => GM_setClipboard(text, 'text/plain');
  const show = (el, value) => { el.style.display = value; };
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const firstPathPart = () => location.pathname.split('/').filter(Boolean)[0] || '';
  const onStory = () => firstPathPart() === 'stories';
  const onImage = () => firstPathPart() === 'image';
  const address = () => location.pathname + location.search;
  // NovelAI's address doesn't always say which story is open, and then every story used to share one memory. So a story
  // is known by its own words as well. The scraps of it that do that stay in Violentmonkey's storage only.
  let known = { url: '', key: '', from: [] };
  let knownAt = 0;
  const idHere = () => new URLSearchParams(location.search).get('id') || '';
  const isIn = (from, story) => (from || []).some((sign) => sign.trim().length > 19 && story.includes(sign));
  const storyKey = () => {
    const url = address();
    const same = known.url === url && known.key;
    if (same && idHere()) return known.key;
    const story = storyNow();
    if (story.trim().length < 80) return same ? known.key : ((idHere() && GM_getValue('whichStory', []).find((item) => item.ids.includes(idHere()))) || { key: url }).key;
    if (same && isIn(known.from, story)) return known.key;
    return knowStory(url, story);
  };
  const knowStory = (url, story) => {
    const list = GM_getValue('whichStory', []);
    const id = idHere();
    const left = (item) => since(item.from, story, story).length; // how much was written after its latest scrap
    let item = (id && list.find((entry) => entry.ids.includes(id)))
      || list.filter((entry) => !(id && entry.ids.length) && isIn(entry.from, story)).sort((a, b) => left(a) - left(b))[0];
    if (!item) {
      item = { key: id ? url : `/stories#${hash(story.slice(0, 400) + Date.now())}`, ids: [] };
      known = { url, key: item.key, from: signs(story) };
      bringOver(item.key, story);
    }
    item = { ...item, ids: [...new Set([...item.ids, id].filter(Boolean))], from: signs(story) };
    known = { url, key: item.key, from: item.from };
    GM_setValue('whichStory', [item, ...list.filter((entry) => entry.key !== item.key)].slice(0, 40));
    return item.key;
  };
  // Before 0.7.40 stories without a name in the address shared a memory. What's certainly this story's comes along, once.
  const bringOver = (key, story) => {
    for (const old of ['/stories', '/stories/']) {
      if (old === key) continue;
      const from = GM_getValue(`outfitFrom:${old}`, {}) || {};
      const [clothes, at] = [load(`outfits:${old}`, {}), load(`outfitAt:${old}`, {})];
      const own = GM_getValue(`outfitFrom:${key}`, {}) || {};
      const after = (signs) => since(signs, story, `${story} `).length;
      const mine = Object.keys(from).filter((name) => isIn(from[name], story) && (!own[name] || after(from[name]) <= after(own[name])));
      if (!mine.length) continue;
      const pick = (all) => Object.fromEntries(mine.filter((name) => all && name in all).map((name) => [name, all[name]]));
      const rest = (all) => Object.fromEntries(Object.entries(all || {}).filter(([name]) => !mine.includes(name)));
      store(`outfits:${key}`, { ...rest(load(`outfits:${key}`, {})), ...pick(clothes) });
      store(`outfitAt:${key}`, { ...load(`outfitAt:${key}`, {}), ...pick(at) });
      GM_setValue(`outfitFrom:${key}`, { ...own, ...pick(from) });
      const looks = GM_getValue(`looksNow:${old}`, {}) || {};
      GM_setValue(`looksNow:${key}`, { ...(GM_getValue(`looksNow:${key}`, {}) || {}), ...Object.fromEntries(Object.entries(looks).filter(([, look]) => isIn(look.from, story))) });
      const shown = GM_getValue(`shown:${old}`, []);
      if (Array.isArray(shown)) GM_setValue(`shown:${key}`, shown.filter((item) => isIn(item.from, story)));
      const place = GM_getValue(`place:${old}`, null);
      if (place && isIn(place.from, story)) GM_setValue(`place:${key}`, place);
    }
  };
  // The scraps are kept up to date as the story grows, since NovelAI lets go of the older ones.
  const keepKnown = () => {
    if (!known.key || Date.now() - knownAt < 20000) return;
    const story = storyNow();
    const key = storyKey();
    if (story.trim().length < 80 || key !== known.key || since(known.from, story, '').length < 400) return;
    knownAt = Date.now();
    known.from = signs(story);
    GM_setValue('whichStory', GM_getValue('whichStory', []).map((item) => (item.key === key ? { ...item, from: known.from } : item)));
  };

  const isVisible = (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };

  const squash = (text) => text.replace(/\s+/g, ' ').trim();

  // ---- Reading an editor ----
  // ProseMirror's own copy is used first: the page can also hold placeholder text.
  // A lone ~ at the very end is only a place kept for the player's next turn, so it isn't part of the story yet.
  const withoutMark = (text) => text.replace(/(^|\n)[ \t]*~\s*$/, '');
  const readEditor = (el) => {
    for (const source of [el, el.wrappedJSObject]) {
      try {
        const node = source && source.pmViewDesc && source.pmViewDesc.node;
        if (node) return withoutMark(String(node.textBetween(0, node.content.size, '\n', '')));
      } catch (error) { /* not readable from here */ }
    }
    return withoutMark([...el.children].map((child) => child.textContent).join('\n'));
  };

  const storyEditor = () => (onStory()
    ? [...document.querySelectorAll(EDITOR)].sort((a, b) => b.textContent.length - a.textContent.length)[0]
    : undefined);

  // ---- Working out what NovelAI wrote last ----
  const hash = (text) => {
    let value = 5381;
    for (let i = 0; i < text.length; i += 1) value = ((value * 33) ^ text.charCodeAt(i)) >>> 0;
    return value;
  };

  const sharedStart = (a, b) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    return i;
  };

  // Follows changes to the story text. Text that appears without the user
  // typing it is taken as NovelAI's. Knows nothing about the page itself.
  const makeTracker = (startText) => {
    let previous = startText;
    let baseline = null; // the story as it was before the latest passage
    let start = 0;
    let passage = '';
    let typedTail = ''; // what the user has typed after the passage
    let lastWrite = -Infinity;

    const remember = (text) => {
      start = sharedStart(baseline, text);
      passage = text.slice(start);
      typedTail = '';
    };

    const locate = (text) => {
      if (!passage.trim()) return null;
      const at = text.startsWith(passage, start) ? start : text.lastIndexOf(passage);
      return at < 0 ? null : { start: at, end: at + passage.length };
    };

    return {
      update(text, { typed, acted, now }) {
        if (text === previous) return false;
        if (typed) {
          if (passage && !text.includes(passage) && baseline !== null) remember(text);
          const place = locate(text);
          if (place) typedTail = text.slice(place.end);
          previous = text;
          return false;
        }
        const retried = baseline !== null && text.startsWith(baseline) && !text.startsWith(previous);
        if (text.length < previous.length && previous.startsWith(text)) {
          baseline = text; // undo, or a retry that removes the old passage first
        } else if (!retried && (baseline === null || (acted && now - lastWrite > 3000))) {
          baseline = previous;
        }
        remember(text);
        previous = text;
        lastWrite = now;
        return true;
      },
      restore(saved) {
        const text = previous.slice(saved.start, saved.start + saved.length);
        if (!saved.length || text.length !== saved.length || hash(text) !== saved.hash) return;
        baseline = previous.slice(0, saved.start);
        start = saved.start;
        passage = text;
      },
      saved: () => ({ start, length: passage.length, hash: hash(passage) }),
      // Where the passage sits in the story now, or null if it isn't the latest
      // one. Unexplained text after it means NovelAI wrote more, unseen.
      find(text) {
        const place = locate(text);
        if (!place) return null;
        const tail = text.slice(place.end);
        return tail.trim() && tail !== typedTail ? null : place;
      },
      describe(text) {
        const place = locate(text);
        return place ? `starts ${place.start}, length ${passage.length}, text after it ${text.length - place.end}, typed ${typedTail.length}` : 'none';
      },
    };
  };

  // ---- Choosing and tidying the scene ----
  const afterSceneBreak = (text) => text.split(/^\s*(?:\*\s*){3,}\s*$|^\s*-{3,}\s*$|^\s*⁂\s*$/m)
    .filter((part) => part.trim()).pop() || '';

  const sentenceStart = (text, at) => {
    const line = text.lastIndexOf('\n', at - 1) + 1;
    const ends = [...text.slice(line, at).matchAll(/[.!?…]["”’')]*\s+/g)];
    const last = ends[ends.length - 1];
    return last ? line + last.index + last[0].length : line;
  };

  // Where the speech around this point opens, or -1 if nobody is speaking there.
  const speechAt = (text, at) => {
    const line = text.lastIndexOf('\n', at - 1) + 1;
    const before = text.slice(line, at);
    if ((before.match(/"/g) || []).length % 2) return line + before.lastIndexOf('"');
    return before.lastIndexOf('“') > before.lastIndexOf('”') ? line + before.lastIndexOf('“') : -1;
  };
  const lastPart = (text, limit) => {
    if (text.length <= limit) return text;
    const cut = text.slice(-limit);
    const next = cut.search(/\n|[.!?…]["”’')]*\s/);
    const kept = next < 0 ? cut : cut.slice(next).replace(/^[.!?…"”’')\s]+/, '');
    // Starting in the middle of what somebody says would take the speech for the story, so it starts after it.
    const rest = speechAt(text, text.length - kept.length) < 0 ? -1 : kept.search(/["”\n]/);
    return rest < 0 ? kept : kept.slice(rest + 1).trimStart() || kept;
  };

  // In text adventures, the user's own turns are lines that start with ">".
  const sinceLastTurn = (text) => {
    const lines = text.split('\n');
    const turn = lines.findLastIndex((line) => /^\s*>/.test(line));
    const reply = turn < 0 ? '' : lines.slice(turn + 1).join('\n');
    return reply.trim() ? reply : null;
  };

  const storyEnding = (text) => {
    const reply = sinceLastTurn(text);
    if (reply) return lastPart(afterSceneBreak(reply), MAX_CHARS);
    const paragraphs = afterSceneBreak(text).split('\n').filter((p) => p.trim());
    const picked = [];
    let length = 0;
    while (paragraphs.length && (picked.length === 0 || length < 600)) {
      const paragraph = paragraphs.pop();
      picked.unshift(paragraph);
      length += paragraph.length;
    }
    return lastPart(picked.join('\n'), MAX_CHARS);
  };

  const lastPassage = (text, place) => {
    if (!place) return null;
    const begins = place.start + text.slice(place.start, place.end).search(/\S/);
    let from = sentenceStart(text, begins);
    if (speechAt(text, from) >= 0) from = speechAt(text, from);
    let scene = afterSceneBreak(text.slice(from, place.end));
    if (scene.trim().length < SHORT_PASSAGE && scene.length === place.end - from) {
      from = text.lastIndexOf('\n', Math.max(0, from - 2)) + 1;
      scene = afterSceneBreak(text.slice(from, place.end));
    }
    return scene.trim() ? lastPart(scene, MAX_CHARS) : null;
  };

  // Quoted speech would be drawn as lettering, and some symbols are prompt commands.
  const tidy = (text, dropSpeech) => {
    let out = text.split('\n').filter((line) => !/^\s*>/.test(line)).join('\n');
    if (dropSpeech) out = out.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/gm, ' ');
    return out
      .replace(/["“”]/g, '')
      .replace(/[|{}[\]*_~]|::/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\s+([,.!?;:])/g, '$1')
      .trim();
  };

  // ---- Asking NovelAI's text model for tags and a summary ----
  let inFlight = null;
  const request = (options) => new Promise((done, fail) => {
    inFlight = GM_xmlhttpRequest({
      timeout: 90000,
      anonymous: true,
      ...options,
      onload: done,
      onerror: () => fail(new Error('network')),
      ontimeout: () => fail(new Error('timeout')),
      onabort: () => fail(new Error('stopped')),
    });
  });

  // An answer usually takes 15 to 30 seconds. Now and then one gets stuck, so after that it's asked once more, and
  // whichever answer comes first is used.
  const SLOW = 45000;
  const requestTwice = (options) => new Promise((done, fail) => {
    const live = new Map();
    let over = false;
    const end = (how, value) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      for (const other of live.values()) if (other && other.abort) other.abort();
      how(value);
    };
    const ask = (name) => {
      live.set(name, null);
      const asked = request(options);
      live.set(name, inFlight);
      inFlight = { abort: () => end(fail, new Error('stopped')) };
      const back = (how, value, good) => {
        live.delete(name);
        if (good || !live.size) end(how, value); // a refusal doesn't count while the other is still on its way
      };
      asked.then((reply) => back(done, reply, reply.status >= 200 && reply.status < 300), (error) => back(fail, error, false));
    };
    const timer = setTimeout(() => { clock({ askedTwice: true }); ask('second'); }, SLOW);
    ask('first');
  });

  // ---- How long each step took ----
  // Times only, none of the story, so a test report can show where a slow picture got stuck.
  let timing = null;
  const clock = (what) => {
    if (!timing) return;
    Object.assign(timing, what);
    store('times', [...listed12('times').filter((item) => item.started !== timing.started), timing].slice(-12));
  };
  const listed12 = (key) => { const list = load(key, []); return Array.isArray(list) ? list : []; };
  const clockImage = (id, what) => {
    const list = listed12('imageTimes');
    const now = list.find((item) => item.id === id) || { id };
    store('imageTimes', [...list.filter((item) => item.id !== id), { ...now, ...what }].slice(-12));
  };
  const timesNow = () => {
    const images = listed12('imageTimes');
    const gap = (from, to) => (from && to ? Math.round((to - from) / 100) / 10 : null);
    return listed12('times').map((item) => {
      const image = images.find((other) => other.id === item.id) || {};
      return {
        at: new Date(item.started).toISOString(), byItself: !!item.auto, goes: item.goes || 1, quietNeeded: item.quiet, status: item.status || 'no answer', askedTwice: !!item.askedTwice, words: item.tokens || null,
        seconds: { storyStoppedToStart: gap(item.wrote, item.started), startToAsked: gap(item.started, item.asked), askedToAnswer: gap(item.asked, item.answered), answerToSent: gap(item.answered, item.sent), sentToImageTab: gap(item.sent, image.got), imageTabToFilled: gap(image.got, image.filled), filledToGenerate: gap(image.filled, image.tapped), generateToPicture: gap(image.tapped, image.made) },
      };
    });
  };

  // Instructions sent to the text model. Editable in the panel (stored in Violentmonkey).
  // Falls back to a minimal prompt if the box is empty.
  const DEFAULT_INSTRUCTION = `You turn a scene from a story into a prompt for an anime image generator. Draw the scene as it stands at its very end.
Reply with only these lines:
Place: where they are now = 2 to 4 place tags
Now: where things stand in the last sentences, under 50 words
Earlier: up to 8 short facts still true, or none
State: NAME = garment: state; ...
Outfit: NAME = story, occasion or everyday: clothing tags
Where: tag = part; ...
Mood: NAME = expression tags
Tags: 12 to 20 Danbooru tags
Details: up to 3 small background things, or none
Summary: one or two plain sentences
Character: NAME = tags for that person
Shot lines as needed.`;
  const getInstruction = () => (typeof instructionBox !== 'undefined' && instructionBox.value.trim()) || DEFAULT_INSTRUCTION;


  // Common tags for what stories imply without saying. All are real Danbooru tags.
  const MENU = `Doing: holding cup, holding phone, holding book, holding bag, holding paper, holding umbrella, holding hands, reading, writing, drinking, eating, cooking, cleaning, typing, driving, smoking, talking on phone, pouring, carrying, reaching, pointing, waving, hug, walking, running, dancing, kneeling, squatting, leaning forward, leaning back, against wall, sitting, on chair, on table, on couch, on bed, lying, crossed arms, crossed legs, hand on own hip, hand on own chin, hand on own face, head rest, elbow on table, arms behind back, hand in pocket, adjusting eyewear, adjusting hair, tying hair, putting on footwear, opening door, looking back, looking down, looking up, looking outside, looking over eyewear
Dressed for something: evening gown, long dress, black dress, high heels, elbow gloves, necklace, shawl, tuxedo, black suit, bowtie, pajamas, nightgown, bathrobe, one-piece swimsuit, sportswear, track suit
Faces: smile, light smile, smirk, grin, laughing, closed eyes, raised eyebrow, parted lips, open mouth, blush, surprised, worried, nervous, sad, tears, sleepy, bored, embarrassed, serious, determined, pout, light frown, annoyed
Places: kitchen, living room, bedroom, bathroom, office, hallway, stairs, balcony, rooftop, cafe, restaurant, bar (place), library, shop, hospital, hotel room, car interior, train interior, airport, city, street, alley, park, garden, forest, beach, bridge, rural, window, doorway, table, desk, couch, bookshelf
Light and weather: day, night, evening, sunset, dusk, morning, sunlight, moonlight, candlelight, neon lights, dim lighting, dark, rain, snow, fog, wind, cloudy sky, overcast, steam, city lights
Between people: holding hands, hand grab, holding another's wrist, holding another's arm, hand on another's shoulder, hand on another's face, hand on another's cheek, hand on another's back, arm around shoulder, arm around waist, hug, hug from behind, arm hug, carrying, helping, whispering, face-to-face, pov hands, reaching towards viewer, outstretched hand
Body: lying, on back, reclining, on floor, arm up, outstretched arm, hand on own chest, hand on own head, squatting, crawling, climbing, jumping, falling, fighting stance, hiding, peeking, aiming, aiming at viewer, grimace, wince, pain, exhausted, half-closed eyes, injury, bruise, bandages
Things: car, seatbelt, steering wheel, windshield, car seat, broken glass, smoke, debris, sparks, gun, holding gun, handgun, flashlight, papers, letter, envelope, key, briefcase, suitcase, handbag, laptop, headset, earpiece, wine glass, champagne flute, mug, teacup, plate, map, newspaper, lamp, desk lamp, chandelier, candle, curtains, mirror, fireplace, clock, open door, elevator, puddle, lamppost, traffic light, crosswalk, parking lot, skyscraper, cityscape, crowd, ballroom, party
Effects: lens flare, light rays, shadow, reflection, light particles, speed lines, motion blur, bokeh`;

  // Scenes often move on. Their last few sentences are where things stand now.
  // "By dawn she had put on her armour" starts a new scene, and whatever came before it is over.
  const PART_OF_DAY = '(?:dawn|daybreak|sunrise|(?:mid)?morning|noon|midday|(?:mid)?afternoon|teatime|dusk|sunset|nightfall|evening|night|midnight|day|week|weekend|month|year|spring|summer|autumn|winter)';
  const NEW_SCENE = new RegExp(`^\\W*(?:(?:by|at) (?:the (?:next|following) )?${PART_OF_DAY}\\b|(?:on |by )?the (?:next|following) ${PART_OF_DAY}\\b|(?:later )?that (?:same )?${PART_OF_DAY}\\b|(?:(?:about|almost|nearly|some|just|barely|less than|more than) )?(?:(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|twenty|thirty|half an|a few|a couple of|several|many|some) )?(?:minutes?|hours?|days?|nights?|weeks?|months?|years?) (?:later|after(?:wards)?|passed|went by)\\b|(?:much |a little |sometime )?later\\b|meanwhile\\b)`, 'i');
  const splitScene = (scene) => {
    const sentences = scene.match(/[^.!?]+[.!?]*\s*/g) || [scene];
    for (let i = sentences.length - 1; i > 0; i -= 1) {
      const rest = sentences.slice(i).join('').trim();
      if (NEW_SCENE.test(sentences[i]) && rest.length >= 80) {
        const [more, moment] = splitScene(rest);
        return [`${sentences.slice(0, i).join('').trim()} ${more}`.trim(), moment];
      }
    }
    let from = sentences.length;
    let size = 0;
    while (from > 0 && size < 450) { from -= 1; size += sentences[from].length; }
    const lead = sentences.slice(0, from).join('').trim();
    return lead.length < 80 ? ['', scene] : [lead, sentences.slice(from).join('').trim()];
  };

  // The model's own chat layout, with its thinking step left empty and the
  // answer already started, so it replies in the expected two lines.
  const modelPrompt = (scene, { older, recent, clothes, moves, where, turns = (text) => text }, looks, extra, matches) => {
    const [lead, moment] = splitScene(scene);
    const plain = (text) => text.replace(/<\|?[^<>\n]*>|\[gMASK\]/g, ' ');
    return `[gMASK]<sop><|system|>\n${[getInstruction(), ...extra].map(plain).join('\n')}<|user|>\nCommon tags:\n${MENU}\n\nMatching tags, found by searching Danbooru for this scene's words:\n${matches.join(', ') || '(none)'}\n\nUsual looks:\n${plain(looks) || '(none given)'}\n\nStory so far:\n${plain(older) || '(nothing)'}\n\nJust before:\n${plain(recent) || '(nothing)'}\n\nEvery mention of clothes, oldest first:\n${plain((clothes || []).map((line) => `- ${line}`).join('\n')) || '(none)'}\n\nEvery move from place to place, oldest first:\n${plain((moves || []).map((line) => `- ${line}`).join('\n')) || '(none)'}\n\n${plain(where || '')}Scene to draw:\n${lead ? `Leading up to it:\n${plain(turns(lead))}\n\n` : ''}The moment to draw:\n${plain(turns(moment))}/nothink<|assistant|>\n<think></think>\nPlace:`;
  };

  const readAnswer = (body) => {
    const pieces = body.trimStart().startsWith('data:')
      ? body.split('\n').filter((line) => /^data:\s*\{/.test(line)).map((line) => line.slice(5))
      : [body];
    return pieces.map((piece) => {
      const choice = (JSON.parse(piece).choices || [])[0] || {};
      return choice.text || (choice.message || choice.delta || {}).content || '';
    }).join('');
  };

  const splitTags = (text) => [...new Set(text.split(/[,\n]/).map(cleanTag).filter((tag) => tag && tag.length < 80 && !/^(?:[\w -]+: ?)?(?:off|on|none|normal)$|^at night$/.test(tag)))];
  const PARTS = ['head', 'chest', 'waist', 'legs', 'feet', 'whole'];
  // "One gloved hand on the rail" still means a pair, unless the story says one is missing.
  const pairs = (answer) => {
    if (/\b(?:one|single|other|lone|missing|lost|left|right) (?:[a-z]+ )?glove\b|\bglove (?:off|in|from)\b/i.test(storyNow().slice(-RECENT_CHARS))) return answer;
    return answer.replace(/\b(?:single|one) ((?:[a-z-]+ ){0,2})gloves?\b/gi, '$1gloves');
  };
  // One picture has one distance and is seen from one side. The first of each counts.
  const oneFrame = (tags) => {
    const groups = [/^(?:(?:very|extreme) )?(?:wide shot|full body|cowboy shot|medium shot|long shot|upper body|portrait|head and shoulders|close-?up)$/, /^(?:from (?:the )?(?:side|behind|front)|straight[- ]on)$/];
    const close = /^(?:extreme )?close-?up$|^portrait$|^head and shoulders$/;
    return tags.filter((tag, i) => groups.every((group) => {
      const first = group.test(tag) && tags.find((other) => group.test(other));
      return !first || first === tag || (close.test(first) && close.test(tag));
    }));
  };
  // "Outfit: Ann = story: red coat; Bea = everyday: blue dress" is two people on one line.
  const onePerLine = (text) => text.replace(/^[ \t]*(Outfit|State|Mood):.*$/gim, (line, label) => line.replace(/;\s*(?=[^;:=\n]+=)/g, `\n${label}: `));
  const parseAnswer = (answer) => {
    const reply = pairs(answer).replace(/<think>[\s\S]*?<\/think>/g, '').replace(/[*#`]/g, '').split('<|')[0].replace(/^[ \t]*[A-Z][a-z]+:[ \t]*NAME\b.*$/gm, ''); // the form itself, copied out
    const nowAt = reply.search(/^[ \t]*Now:/im);
    const whole = reply.slice(Math.max(0, nowAt)).replace(/^\s*Now:/i, '');
    const spot = nowAt > 0 ? reply.slice(0, nowAt).replace(/^\s*Place:/i, '').split('=').map((part) => part.trim()) : [];
    const place = spot.length > 2 ? { where: tidy(spot[1], false).replace(/[.\s]+$/, ''), tags: splitTags(spot[2]).slice(0, 4) }
      : spot.length === 2 ? { where: tidy(spot[0], false).replace(/[.\s]+$/, ''), tags: splitTags(spot[1]).slice(0, 4) } // it left out the first part
      : spot.length === 1 && spot[0] ? { where: tidy(spot[0], false).replace(/[.\s]+$/, ''), tags: [] } : { where: '', tags: [] };
    const tagsAt = whole.search(/^[ \t]*Tags:/im);
    const before = whole.slice(0, Math.max(0, tagsAt));
    const outfits = [...onePerLine(before).matchAll(/^[ \t]*Outfit:\s*([^=\n]+?)\s*=\s*(story|occasion|everyday)\b[^:\n]*:(.*)$/gim)]
      .map(([, name, from, list]) => ({ name, from: from.toLowerCase(), tags: splitTags(list) })).filter((item) => item.tags.length);
    const states = [...onePerLine(before).matchAll(/^[ \t]*State:\s*([^=\n]+?)\s*=(.*)$/gim)].map(([, name, list]) => ({
      name,
      items: list.split(/;|,(?=[^,;:]+:)/).map((item) => item.replace(/^([^:]*[^:\s]) ((?:hiked|pulled|pushed|rolled|ridden|bunched|rucked|torn|ripped|unbuttoned|unzipped|undone|open|untucked|loose(?:ned)?|off)(?: (?:up|down|open|aside))?)\s*$/i, '$1: $2').split(':').map((part) => cleanTag(part))).map(([garment, state]) => [garment, state && state.replace(/^loosened$/, 'loose')]).map(([garment, state]) => [garment, /^(?:hiked|pulled|pushed|rolled|ridden|bunched|rucked|torn|ripped|unbuttoned|unzipped|undone|open|untucked|loose|rumpled|wrinkled|crumpled|dirty|muddy|stained|soaked|wet)(?: (?:up|down|open|aside))?$/.test(state) ? (/ (?:up|down|open|aside)$/.test(state) ? `${garment} ${state}` : `${state} ${garment}`) : state]).filter(([garment, state]) => garment && state && !/^(?:on|worn|normal|as normal|none|intact|fine)$/.test(state)),
    }));
    const facts = before.split(/^[ \t]*(?:State|Outfit|Where|Mood|Unseen):/im)[0].split(/^[ \t]*Earlier:/im);
    const now = facts.length > 1 ? tidy(facts[0], false) : '';
    const places = {};
    for (const [, line] of before.matchAll(/^[ \t]*Where:(.*)$/gim)) {
      for (const [, list, part] of line.matchAll(/([^;=]+)=\s*(head|chest|waist|legs|feet|whole)\b/gi)) for (const tag of splitTags(list)) places[tag] = part.toLowerCase() === 'whole' ? 1 : PARTS.indexOf(part.toLowerCase()); // a long coat still shows from the chest up
    }
    const moods = [...onePerLine(before).matchAll(/^[ \t]*Mood:\s*([^=\n]+?)\s*=(.*)$/gim)].map(([, name, list]) => ({ name, tags: splitTags(list) }));
    const earlier = tidy(facts[facts.length - 1], false).replace(/^none\W*$/i, '');
    const text = whole.slice(Math.max(0, tagsAt)).replace(/^\s*Tags:/i, '');
    const view = (text.match(/^\s*View:\s*(pov|camera|together)\b/im) || [])[1];
    const shots = [...text.matchAll(/^[ \t]*Shot\s*(pov|camera|together)?[^:=\n]*:(?:([^=\n]*)=)?(.*)$/gim)]
      .flatMap(([, kind, why, line]) => {
        const part = (name) => (line.match(new RegExp(`\\b${name}:((?:(?!\\b(?:face|hides):).)*)`, 'i')) || [])[1] || '';
        const list = line.split(/[;,.]?\s*\b(?:face|hides):/i)[0];
        const [face, hides] = [part('face').replace(/[;.\s]+$/, ''), part('hides')];
        // "Upper body, from side; or close-up, her face on the left" is two pictures. Sent as one, NovelAI draws her twice.
        return list.split(/[;.]\s*or\b[:,]?\s+|,?\s+or\s+(?=(?:(?:very|extreme) )?(?:wide|close|cowboy|upper|portrait|full body|medium|long shot))|\(\d\)\s*/i).filter((one) => /\w/.test(one)).map((one) => ({ pov: /pov/i.test(kind || ''), both: /together/i.test(kind || ''), why: tidy(why || '', false).replace(/[.\s]+$/, ''), tags: oneFrame(splitTags(one)), noFace: /^\s*(?:hidden|none|not visible|n\/a)\b/i.test(face), face: splitTags(face).filter((tag) => !/^(?:hidden|none|not visible|n\/a)\b/.test(tag)), hides: splitTags(hides).filter((tag) => tag !== 'none') }));
      }).filter((shot) => shot.tags.length);
    const [shared, ...lines] = text.replace(/^[ \t]*(?:View\b|Shot\b[^:=\n]*):.*$/gim, '').split(/^\s*Character[^:\n]*:/im);
    const [head, ...rest] = shared.split(/\bSummary:/i);
    const [tags, details = ''] = head.split(/\bDetails:/i);
    return {
      place,
      now,
      unseen: splitTags((whole.match(/^[ \t]*Unseen:(?:[^=\n]*=)?(.*)$/im) || [])[1] || '').filter((tag) => !/^(?:none|nothing|unknown)\b/.test(tag)),
      moods,
      places,
      states,
      earlier,
      outfits,
      shots,
      view: view && { pov: 'pov', camera: 'out', together: 'with' }[view.toLowerCase()],
      tags: splitTags(tags),
      details: splitTags(details).filter((tag) => !/^(?:none|n\/a|nothing)$/.test(tag)).slice(0, 3),
      summary: tidy(rest.join(' ').split(/\n\s*(?:Tags|Details|Unseen|State|Outfit|Where|Mood|Earlier|Now|Place):/i)[0], true).split(/(?<=[.!?])\s+/).filter((line) => line.length < 16 || !`${getInstruction()}\n${DEFAULT_INSTRUCTION}`.toLowerCase().includes(line.toLowerCase())).join(' '),
      people: lines.map((line) => {
        const [, name, list] = line.split('\n')[0].match(/^\s*([^=:]*?)\s*[=:](.*)$/) || [0, 'Person', line.split('\n')[0]];
        return { name, tags: splitTags(list) };
      }).filter((person) => person.tags.length),
    };
  };

  const PROBLEMS = {
    400: 'NovelAI turned the request down. It may be too much story for your plan, so pick a smaller amount under Picture settings. If that doesn\'t help, tap Copy details and send me that.',
    401: 'NovelAI didn\'t accept your token. Tap Token and paste it in again.',
    402: 'NovelAI says this needs an active subscription.',
    403: 'NovelAI says your account can\'t use this model.',
    429: 'NovelAI says that\'s too many requests. Give it a minute, then try again.',
  };
  let lastRead = 'none'; // sizes only
  let readWords = 0;
  let lastAsk = null; // what was asked and what came back, for a test report
  const askModel = async (token, scene, earlier, looks, extra, matches) => {
    readWords = `${earlier.older} ${earlier.recent} ${scene}`.split(/\s+/).filter(Boolean).length;
    lastRead = `${earlier.older.length}+${earlier.recent.length}+${scene.length}`;
    const prompt = modelPrompt(scene, earlier, looks, extra, matches);
    lastAsk = { at: Date.now(), prompt, status: 'no answer', reply: '' };
    let reply;
    try {
      clock({ asked: Date.now() });
      reply = await requestTwice({
        method: 'POST',
        url: TEXT_URL,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: JSON.stringify({
          model: TEXT_MODEL,
          prompt,
          max_tokens: 2000,
          temperature: 0.5,
          top_p: 0.95,
          stop: ['<|user|>', '<|endoftext|>'],
          stream: false,
        }),
      });
    } catch (error) {
      draftLog = error.message;
      clock({ answered: Date.now(), status: error.message });
      throw new Error(error.message === 'timeout' ? 'NovelAI took too long to answer. Try again.' : 'I couldn\'t reach NovelAI. Check your connection, then try again.');
    }
    lastAsk.status = reply.status;
    lastAsk.took = Date.now() - lastAsk.at;
    clock({ answered: Date.now(), status: reply.status, tokens: +((/"completion_tokens":\s*(\d+)/.exec(reply.responseText) || [])[1] || 0) });
    lastAsk.reply = reply.responseText;
    draftLog = `status ${reply.status}, answer ${reply.responseText.length} characters`;
    if (reply.status < 200 || reply.status > 299) {
      throw new Error(PROBLEMS[reply.status] || `NovelAI had a problem (${reply.status}). Try again in a minute.`);
    }
    let result = { tags: [], summary: '', people: [] };
    try { result = parseAnswer(readAnswer(reply.responseText)); } catch (error) { draftLog += ', unreadable'; }
    draftLog += `, ${result.tags.length} tags, summary ${result.summary.length}, ${result.people.length} characters`;
    if (!result.tags.length) throw new Error('NovelAI\'s answer had no tags in it. Try again, or tap Copy details and send me that.');
    return result;
  };

  // ---- Finding the open story's lorebook on the page ----
  // NovelAI's page keeps the story in its own memory. This looks through it, nearest
  // the editor first so another story's lorebook isn't picked. It only reads.
  const typeOf = (value) => Object.prototype.toString.call(value);
  const storedParts = (object) => {
    const kind = typeOf(object);
    if (kind === '[object Map]' || kind === '[object Set]') return [...object.values()].map((value) => ['', value]);
    if (/Array\]$/.test(kind) && kind !== '[object Array]') return [];
    return Object.getOwnPropertyNames(object).flatMap((name) => {
      const property = Object.getOwnPropertyDescriptor(object, name);
      return property && 'value' in property ? [[name, property.value]] : [];
    });
  };
  const LINKS = ['return', 'child', 'sibling', 'alternate', 'stateNode', '_owner', '_debugOwner'];
  const findLorebook = (editor) => {
    const isBook = (value) => typeOf(value.entries) === '[object Array]' && typeOf(value.categories) === '[object Array]';
    const seen = new Set();
    const stop = Date.now() + 2500;
    const search = (start, skip) => {
      const queue = [start];
      for (let i = 0; i < queue.length && i < 300000 && Date.now() < stop; i += 1) {
        try {
          if (typeof queue[i].nodeType === 'number' || queue[i].window === queue[i]) continue;
          for (const [name, value] of storedParts(queue[i])) {
            if (!value || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) continue;
            if (skip && LINKS.includes(name)) continue;
            if (name === 'lorebook' && isBook(value)) return value;
            seen.add(value);
            queue.push(value);
          }
        } catch (error) { /* not readable from here */ }
      }
      return null;
    };
    for (let el = editor; el; el = el.parentElement) {
      const page = el.wrappedJSObject || el;
      const key = Object.getOwnPropertyNames(page).find((name) => /^__react(Fiber|InternalInstance)\$/.test(name));
      if (!key) continue;
      let top = page[key];
      for (let fiber = top; fiber; fiber = fiber.return) {
        const book = search(fiber, true);
        if (book) return book;
        top = fiber;
      }
      seen.clear();
      return search(top, false);
    }
    return null;
  };

  // ---- Characters' looks from the lorebook ----
  // "thirty-three", "fifties", "early twenties" or "33" as a number, or 0.
  const readAge = (text) => {
    const digits = text.match(/\b(\d{1,3})\b/);
    if (digits) return +digits[1];
    const teen = text.match(/\b(thir|four|fif|six|seven|eigh|nine)teen/i);
    if (teen) return 13 + ['thir', 'four', 'fif', 'six', 'seven', 'eigh', 'nine'].indexOf(teen[1].toLowerCase());
    if (/\bteen/i.test(text)) return 16;
    const tens = text.match(/\b(twent|thirt|fort|fift|sixt|sevent|eight|ninet)(y|ies)(?:-(one|two|three|four|five|six|seven|eight|nine))?/i);
    if (!tens) return 0;
    const ten = 20 + 10 * ['twent', 'thirt', 'fort', 'fift', 'sixt', 'sevent', 'eight', 'ninet'].indexOf(tens[1].toLowerCase());
    const unit = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'].indexOf((tens[3] || '').toLowerCase()) + 1;
    const part = tens[2] === 'y' ? unit : /early/i.test(text) ? 2 : /late/i.test(text) ? 8 : 5;
    return ten + part;
  };
  const readCharacters = (entries) => [...(entries || [])].flatMap((entry) => {
    const text = String(entry.text || '');
    const line = (names) => (text.match(new RegExp(`^(?:${names}):[ \\t]*(.+)$`, 'im')) || [])[1] || '';
    const look = line('Appearance|Looks?');
    if (entry.enabled === false || !look || !/^Type:\s*Character/im.test(text)) return [];
    const first = text.split('\n').find((part) => /\w/.test(part));
    return [{
      name: (/^[\w ]+:/.test(first) ? entry.displayName : first.split(',')[0]).trim(),
      look: [line('Gender'), line('Age').slice(0, 60), look.slice(0, 500), line('Outfit|Clothing|Clothes|Attire|Wears').slice(0, 200), line('Role|Job|Occupation').slice(0, 150)]
        .filter(Boolean).join('; '),
      age: readAge(line('Age').split(';')[0]) || readAge((look.split(/[,;]/)[0].match(/^[a-z -]+$/i) || [''])[0]),
      keys: [...(entry.keys || [])].map(String),
      always: !!entry.forceActivation,
      aka: line('AKA').replace(/\([^)]*\)/g, '').split(/[,;]/).map((name) => name.trim()),
    }];
  });

  // An "Image tags" entry holds ready-made tags for each character. It has no keys,
  // so the story model never sees it.
  // NovelAI's emphasis, 1.3::tags::, can sit in a line of tags. The number comes off and is kept beside
  // them, and tags under a negative number belong with the ones to avoid.
  const readTagLine = (text) => {
    const weights = {};
    const avoid = [];
    const rest = text.replace(/(-?\d*\.?\d+)::(.*?)(?:::|$)/g, (all, number, inside) => {
      const tags = splitTags(inside);
      if (+number < 0) { avoid.push(...tags); return ','; }
      for (const tag of tags) weights[tag] = +number;
      return `,${inside},`;
    });
    return { tags: splitTags(rest), weights, avoid };
  };
  const readImageTags = (entries) => [...(entries || [])]
    .filter((entry) => entry.enabled !== false && /^Type:\s*Image tags\s*$/im.test(String(entry.text || '')))
    .flatMap((entry) => String(entry.text).split(/\n\s*\n/)).flatMap((block) => {
      const line = (name) => (block.match(new RegExp(`^${name}:[ \\t]*(.+)$`, 'im')) || [0, ''])[1].trim();
      const kind = line('Kind').toLowerCase();
      const looks = readTagLine(line('Looks'));
      const avoid = readTagLine(line('Avoid'));
      return line('Name') ? [{
        name: line('Name'),
        kind: /^(?:girl|boy|other)$/.test(kind) ? kind : '',
        age: readAge(line('Age')),
        looks: looks.tags,
        weights: looks.weights,
        clothes: readTagLine(line('Clothes')).tags,
        outfits: [...block.matchAll(/^Outfit[ \t]*(?:\([^)\n]*\))?:[ \t]*(.+)$/gim)].map((found) => readTagLine(found[1]).tags),
        outfitNames: [...block.matchAll(/^Outfit[ \t]*(?:\(([^)\n]*)\))?:[ \t]*.+$/gim)].map((found) => (found[1] || '').trim()),
        avoid: [...new Set([...avoid.tags, ...avoid.avoid, ...looks.avoid])].filter((tag) => !looks.tags.includes(tag)),
        notes: line('Notes').replace(/[|{}[\]]|::/g, ' ').replace(/\s+/g, ' ').replace(/[\s.]+$/, '').slice(0, 400),
      }] : [];
    });
  const sameName = (list, name) => {
    const first = (text) => text.toLowerCase().split(' ')[0];
    return list.find((item) => item.name.toLowerCase() === name.toLowerCase()) || list.find((item) => first(item.name) === first(name));
  };
  const readLorebook = (entries) => {
    const people = readCharacters(entries);
    for (const block of readImageTags(entries)) {
      const person = sameName(people, block.name);
      if (person) Object.assign(person, { set: block, age: block.age || person.age });
      else people.push({ name: block.name, look: '', keys: [], always: false, age: block.age, set: block });
    }
    return people;
  };
  const describe = (person) => {
    const { looks, clothes, outfits = [], outfitNames = [] } = person.set || { looks: [], clothes: [] };
    return [person.look, looks.length && `Fixed look tags: ${looks.join(', ')}`, clothes.length && `Everyday clothes, for ordinary days only: ${clothes.join(', ')}`,
      ...outfits.map((tags, i) => `Set outfit${outfitNames[i] ? ` (${outfitNames[i]})` : ''}: ${tags.join(', ')}`)].filter(Boolean).join('; ');
  };

  // NovelAI's key rules: whole words in any case, /slashes/ for a pattern, & for both.
  const keyFits = (key, text) => key.split(/\s+&\s+/).every((part) => {
    const pattern = part.match(/^\/(.+)\/([a-z]*)$/);
    try {
      return (pattern ? new RegExp(pattern[1], pattern[2].replace(/[gy]/g, ''))
        : new RegExp(`(?<![\\p{L}\\p{N}])${part.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu')).test(text);
    } catch (error) { return false; }
  });
  const inScene = (person, text) => person.always || [person.name, ...person.keys].some((key) => key && keyFits(key, text));
  // Named isn't the same as there. People are there when the story shows them doing something, or somebody speaks to them.
  // Talked about, thought about or remembered, they stay out of the picture.
  const THINKS_OF = /\b(?:about|of|like|unlike|than|to be|weren['’]?t|wasn['’]?t|isn['’]?t|remember\w*|recall\w*|mention\w*|miss(?:ed|es|ing)?|blam\w+|imagin\w+|pictur\w+|because of|thanks to|since|ex|former|named|called|ask\w* after)\s+(?:[\w'’-]+\s+){0,2}$/i;
  const BACK_THEN = /\b(?:(?:time|years?|months?|weeks|days|past|history|life|partnership|happened|work(?:ed|ing)|business)\s+(?:with|to)|what|whatever|how|whether|if|as though)\s+$/i;
  const BODY_PARTS = 'hands?|eyes?|voice|face|arms?|fingers?|head|mouth|smile|gaze|shoulders?|breath|lips|hair|brow|jaw|laugh|grin|expression|fist|knees?|feet|foot|back';
  const SPEECH = /^([^"\n]*[^\s"(—–-])"(?=\s|$)|"([^"\n]*)(?:"|$)|^([^“”\n]*)”|“([^”\n]*)(?:”|$)/gm;
  // The last stretch of the story, always from the start of a paragraph: half a speech reads like storytelling.
  const lastLines = (text, length) => text.slice(text.lastIndexOf('\n', Math.max(0, text.length - length)) + 1);
  // 'here', 'talked' (named, but not there), or '' when the text doesn't say.
  const presence = (person, near, before = '') => {
    if (person.always) return 'here';
    const scene = lastLines(before.split(/^\s*(?:\*\s*){3}$|^\s*⁂\s*$/m).pop(), 6000);
    const names = [person.name, ...person.keys].filter((key) => key && !/^\/|&/.test(key)).map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
    const patterns = person.keys.filter((key) => /^\//.test(key)).map((key) => (key.match(/^\/(.+)\/[a-z]*$/) || [])[1]).filter(Boolean);
    const first = person.name.split(' ')[0];
    if (first.length > 2 && !/^(?:the|mrs?|ms|miss|dr|sir|lady|lord|captain|colonel|major|professor|father|sister|brother|old|young)$/i.test(first)) names.push(first);
    const named = (text) => inScene(person, text) || (names.includes(first) && new RegExp(`(?<![\\p{L}\\p{N}])${first}(?![\\p{L}\\p{N}])`, 'u').test(text)); // Frank, but not frank
    if (!named(near) && !named(scene)) return '';
    let name;
    try { name = `(?<![\\p{L}\\p{N}])(?:${[...names, ...patterns].join('|')})(?![\\p{L}\\p{N}])`; new RegExp(name, 'u'); } catch (error) { return named(near) ? 'here' : ''; }
    // "Brett, sit down" and "Sit down, Brett." are said to him. "Brett. He lied to you" and "it was Brett, who lied" aren't.
    const ASIDE = '(?!,\\s*(?:who|whose|whom|the|my|your|her|his|our|their|and|or|a|an|of all)\\b)';
    const called = new RegExp(`(?:(?:,|\\b(?:[Hh]ey|[Oo]h|[Hh]ello|[Hh]i|[Tt]hanks|[Tt]hank you|[Ss]orry|[Pp]lease|[Yy]es|[Nn]o|[Dd]ear))\\s+${name}\\s*${ASIDE}(?:[,.!?…—-]|$)|(?:^|[.!?…—-]\\s*)${name}\\s*${ASIDE}[,!])`, 'u');
    const quotes = (text) => [...text.matchAll(SPEECH)].map((found) => (found[1] || found[2] || found[3] || found[4] || '').trim());
    const shows = (text) => text.replace(SPEECH, ' " ').split(/(?<=[.!?])\s+|\n+/).some((line) => [...line.matchAll(new RegExp(name, 'gu'))].some((found) => {
      const [front, after] = [line.slice(0, found.index), line.slice(found.index + found[0].length)];
      if (/\b(?:like|to (?:see|meet|visit|find|call|ring|phone|contact))\s+$/i.test(front) && /^\s*(?:[.,;!?]|$)/.test(after)) return false;
      if (/^(?:['’]s|\s+(?:is|was|had been)) (?:\w+ )?(?:my|his|her|our|an?|the) (?:\w+ ){0,2}?(?:friend|mate|brother|sister|mother|father|boss|handler|contact|colleague|partner|husband|wife|ex|boyfriend|girlfriend|enemy)\b/i.test(after)) return false;
      if (THINKS_OF.test(front) || /^\s+(?:had|would|will|might|may|should|used to)\b|^['’](?:d|ll)\b/i.test(after) || BACK_THEN.test(front) || /^\s+(?:and (?:I|\w+)\s+(?:had|used to)|who had|hadn['’]t)\b/i.test(after)) return false;
      return !/^['’]s?\b/.test(after) || new RegExp(`^['’]s? (?:\\w+ )?(?:${BODY_PARTS})\\b`, 'i').test(after);
    }));
    if (shows(near) || shows(scene) || quotes(near).some((said) => called.test(said))) return named(near) ? 'here' : '';
    return 'talked';
  };

  // ---- Checking tags against Danbooru's ----
  const cleanTag = (tag) => tag.toLowerCase().replace(/["“”|{}[\]<>]|::/g, '').replace(/_/g, ' ').replace(/\s+/g, ' ')
    .replace(/^[\s\-.\d)]*(?=\s)|[\s.;]+$/g, '').trim();
  const PEOPLE = /^(?:\d\+?|multiple )(?:girl|boy|other)s?$|^(?:girl|boy|other|no humans)$/;

  // General tags only: the list also holds artists, series and characters.
  const stem = (word) => {
    let out = word.replace(/['’]s?$/, '');
    out = out.replace(out.length > 4 ? /(?:ing|ed|es|s)$/ : /s$/, '');
    if (out.length > 3) out = out.replace(/([^aeiouls])\1$/, '$1');
    return out.length > 4 ? out.replace(/e$/, '') : out;
  };
  const MIN_USES = 300;
  // Each line is a tag, ten times the log of its uses, then its other names.
  const makeTagList = (text) => {
    const names = new Set();
    const other = new Map();
    const byWord = new Map();
    const byStem = new Map();
    for (const line of text.split('\n')) {
      const [name, size, ...aliases] = line.split('|');
      const uses = 10 ** (size / 10);
      names.add(name);
      if (uses >= MIN_USES) {
        for (const form of [name, ...aliases]) {
          if (!/^[a-z' -]{3,}$/.test(form)) continue;
          const words = form.split(/[ -]/).map(stem);
          if (new Set(words).size < words.length) continue;
          const key = words.reduce((a, b) => (a.length >= b.length ? a : b));
          if (!byStem.has(key)) byStem.set(key, []);
          byStem.get(key).push({ name, words, uses });
        }
      }
      for (const alias of aliases) if (!other.has(alias)) other.set(alias, name);
      for (const word of name.split(' ')) {
        if (!byWord.has(word)) byWord.set(word, []);
        byWord.get(word).push(name); // most used first, as in the list
      }
    }
    const exact = (tag) => {
      const found = [tag, tag.replace(/s$/, ''), `${tag}s`, tag.replace(/ /g, '')].find((form) => names.has(form) || other.has(form));
      return found && (names.has(found) ? found : other.get(found));
    };
    const nearest = (tag) => {
      const words = tag.split(' ');
      let best = null;
      let top = 0.6;
      for (const name of new Set(words.flatMap((word) => byWord.get(word) || []))) {
        const parts = name.split(' ');
        const score = (2 * parts.filter((part) => words.includes(part)).length) / (parts.length + words.length);
        if (score > top) { best = name; top = score; }
      }
      return best;
    };
    // Searches every tag for ones whose words sit close together in a sentence.
    const search = (parts, limit) => {
      const best = new Map();
      for (const [text, weight] of parts) {
        for (const sentence of text.toLowerCase().split(/[.!?;\n]+/)) {
          const at = new Map();
          (sentence.match(/[a-z'’]+/g) || []).map(stem).forEach((word, i) => { if (!at.has(word)) at.set(word, i); });
          for (const word of at.keys()) {
            for (const tag of byStem.get(word) || []) {
              if (!tag.words.every((item) => at.has(item))) continue;
              const places = tag.words.map((item) => at.get(item));
              const several = tag.words.length > 1;
              if (several && Math.max(...places) - Math.min(...places) > tag.words.length + 3) continue;
              const score = weight * (several ? 3 + tag.words.length : 1) + Math.log10(tag.uses) / 3;
              if (!(best.get(tag.name) >= score)) best.set(tag.name, score);
            }
          }
        }
      }
      return [...best].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name]) => name);
    };
    return { size: names.size, exact, nearest, search };
  };

  let tagList = null;
  // The list is built in, and only unpacked for the first draft.
  const loadTagList = () => {
    tagList = tagList || makeTagList(TAG_DATA);
    return tagList;
  };

  // ---- Page wiring for the story ----
  let tracker = null;
  let trackedKey = '';
  let trackedEditor = null;
  let settledAt = 0;
  let swapped = false; // NovelAI put a new editor in place of the old one, same story
  let typedAt = -Infinity;
  let pastedAt = -Infinity;
  let restarts = 0;
  let seenText = '';
  const history = []; // sizes only, for Copy details
  let acted = false;
  let queued = false;
  let writtenAt = 0; // when the story last changed without him typing
  let sentAt = -Infinity; // his last click or Enter on the page, which may have sent his turn
  let turnLanded = false; // the newest text turned up all at once right after that, so it may be his own
  let autoDue = false; // NovelAI wrote something that hasn't been drafted yet

  const isOurs = (event) => event.target === host;
  for (const type of ['beforeinput', 'paste', 'compositionupdate']) {
    on(page, type, (event) => {
      if (!isOurs(event) && event.target.closest && event.target.closest(EDITOR)) {
        typedAt = Date.now();
        if (type === 'paste') pastedAt = typedAt;
      }
    }, true);
  }
  for (const type of ['pointerdown', 'keydown']) {
    on(page, type, (event) => {
      if (isOurs(event)) return;
      acted = true;
      if (type === 'pointerdown' || event.key === 'Enter') sentAt = Date.now();
    }, true);
  }

  // His turns start with ~. One on its own is only NovelAI's stop mark.
  const endsOnHisTurn = (text) => /^\s*[~>]\s*\S/.test(text.trimEnd().split('\n').pop());
  // How long the story must sit still before it counts as finished.
  const settleTime = () => {
    if (endsOnHisTurn(seenText)) return Infinity; // NovelAI hasn't answered yet
    if (turnLanded) return 15000; // probably his, and the answer can be slow to start
    const finished = /[.!?…]["”'’)*_]*\s*~?\s*$/.test(seenText);
    return finished ? QUIET_TIME : PAUSE_TIME; // stopping mid-sentence is usually a pause
  };
  const settled = () => Date.now() - writtenAt >= settleTime();

  const passageStoreKey = () => `passage:${trackedKey}`;

  const checkStory = () => {
    queued = false;
    if (!tracker || !trackedEditor.isConnected || address() !== trackedKey) return;
    const text = readEditor(trackedEditor);
    const now = Date.now();
    if (now < settledAt) { // the story is still loading in
      if (swapped) return;
      startTracking(trackedEditor, text, settledAt);
      return;
    }
    swapped = false;
    if (text === seenText) return;
    const grew = text.length - seenText.length;
    const typed = now - pastedAt < 600 || (now - typedAt < 600 && grew <= MAX_TYPED);
    // Spaces changing, or a few letters trimmed off the end, is NovelAI tidying up and not a new passage.
    const tidied = !typed && (squash(text) === squash(seenText) || (seenText.startsWith(text) && -grew <= MAX_TYPED));
    const undone = seenText.startsWith(text);
    const appended = text.startsWith(seenText);
    const hisTurn = !typed && appended && endsOnHisTurn(text);
    // In a story where his turns are marked, words without a mark are NovelAI's, even if he tapped the page as they landed.
    const unmarked = /^\s*~\s*\S/m.test(seenText) && !/^\s*[~>]\s*\S/m.test(text.slice(seenText.length));
    if (!typed && !tidied) turnLanded = appended && grew > MAX_TYPED && now - sentAt < 800 && !unmarked;
    seenText = text;
    if (!typed && !tidied) writtenAt = now;
    // A retry can come out shorter than what it replaced, so only a plain undo doesn't count.
    if (!typed && !tidied && !undone) { autoDue = true; showOpener(); }
    history.push(`${typed ? 'typed' : 'written'} ${grew}`);
    if (history.length > 12) history.shift();
    if (tracker.update(text, { typed: typed || hisTurn, acted, now })) {
      acted = false;
      store(passageStoreKey(), tracker.saved());
    }
    if (tidied && !autoDue && readyFor) readyFor = passageNow();
  };

  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    setTimeout(checkStory, 200);
  });

  function startTracking(editor, text, settles) {
    tracker = makeTracker(text);
    seenText = text;
    const saved = load(passageStoreKey(), null);
    if (saved) tracker.restore(saved);
    settledAt = settles;
    if (editor !== trackedEditor) {
      observer.disconnect();
      observer.observe(editor, { childList: true, characterData: true, subtree: true });
      trackedEditor = editor;
      restarts += 1;
    }
  }

  // The length of each story as last seen, so text written just before a reload isn't missed.
  let notedKey = '';
  let noted = -1;
  const noteStory = () => {
    if (swapped || Date.now() < settledAt || !seenText) return;
    const key = `seen:${trackedKey}`;
    if (notedKey !== trackedKey) {
      notedKey = trackedKey;
      noted = load(key, -1);
      if (noted >= 0 && seenText.length > noted + MAX_TYPED) { autoDue = true; writtenAt = Date.now(); }
    }
    if (autoDue || noted === seenText.length) return;
    noted = seenText.length;
    store(key, noted);
  };

  const followStory = () => {
    const editor = storyEditor();
    if (!editor) return;
    keepKnown();
    if (styleFor && styleFor !== storyKey()) { showStyle(); showSize(); } // another story, with the panel left open
    if (address() !== trackedKey) {
      trackedKey = address();
      startTracking(editor, readEditor(editor), Date.now() + 2500);
    } else if (editor !== trackedEditor) {
      // What NovelAI wrote may arrive along with the new editor, so the old text is
      // kept to compare with once the new one has loaded.
      observer.disconnect();
      observer.observe(editor, { childList: true, characterData: true, subtree: true });
      trackedEditor = editor;
      restarts += 1;
      swapped = true;
      settledAt = Date.now() + 1000;
    } else checkStory(); // in case the watcher missed something
    noteStory();
  };

  const highlighted = () => {
    const selection = page.getSelection();
    const node = selection && selection.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el && el.closest(EDITOR) ? selection.toString().trim() : '';
  };

  // ---- Panel. Styles are set directly so page rules can't block them. ----
  const make = (tag, css, text) => {
    const el = page.createElement(tag);
    el.style.cssText = css;
    if (text) el.textContent = text;
    return el;
  };
  const BUTTON = `font:600 15px sans-serif;padding:11px 14px;border:0;border-radius:10px;background:${BUTTON_COLOUR};color:${BUTTON_TEXT};`;
  const DARK = 'background:#33365a;color:#fff;';
  const ROW = 'display:flex;flex-wrap:wrap;gap:8px;';
  const FIELD = 'width:100%;box-sizing:border-box;font:16px sans-serif;padding:10px;border:1px solid #444866;border-radius:10px;background:#0b0c1c;color:#fff;';

  const host = make('div', 'all:initial;position:fixed;z-index:2147483647;top:0;left:0;width:0;height:0;');
  host.id = HOST_ID;
  const root = host.attachShadow({ mode: 'closed' });
  // Keeps typing in the panel from setting off NovelAI's shortcuts.
  for (const type of ['keydown', 'keyup', 'keypress']) on(host, type, (event) => event.stopPropagation());

  // Two round buttons on the story page: one makes the picture, the other opens the panel.
  const drawing = (...shapes) => {
    const svg = page.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: 26, height: 26, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) svg.setAttribute(name, value);
    svg.style.cssText = 'display:block;pointer-events:none;';
    for (const [d, solid] of shapes) {
      const path = page.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      if (solid) { path.setAttribute('fill', 'currentColor'); path.setAttribute('stroke', 'none'); }
      svg.append(path);
    }
    return svg;
  };
  const ROUND = `position:relative;flex:none;display:flex;align-items:center;justify-content:center;width:50px;height:50px;padding:0;border-radius:25px;border:1px solid color-mix(in srgb, ${BUTTON_COLOUR} 33%, transparent);box-shadow:0 2px 10px #0008;touch-action:none;`;
  let pictureCover = null;
  const opener = make('div', 'position:fixed;right:12px;top:72px;display:flex;gap:8px;touch-action:none;');
  const pictureButton = make('button', ROUND + DARK);
  // A framed landscape with a sparkle in the corner.
  pictureButton.append(drawing(['M13 4H5.5A2.5 2.5 0 0 0 3 6.5v11A2.5 2.5 0 0 0 5.5 20h12a2.5 2.5 0 0 0 2.5-2.5V11'], ['M3.5 17.5l4.6-4.8a1.6 1.6 0 0 1 2.3 0l3 3.2 1.5-1.5a1.6 1.6 0 0 1 2.3 0l2.6 2.7'], ['M8 7.4a1.3 1.3 0 1 1 0 2.6a1.3 1.3 0 1 1 0-2.6z', true], ['M18.7 1.2l1 2.9 2.9 1-2.9 1-1 2.9-1-2.9-2.9-1 2.9-1z', true]));
  // A bright arc that runs round the button for as long as something is on its way.
  const ring = drawing(['M12 1a11 11 0 0 1 11 11']);
  ring.style.cssText = `position:absolute;top:-6px;left:-6px;width:60px;height:60px;color:${RING_COLOUR};pointer-events:none;display:none;`;
  ring.setAttribute('stroke-width', '2');
  ring.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 1000, iterations: Infinity });
  // While NovelAI is still writing it's a pale dotted circle instead, turning slowly.
  const waitRing = drawing(['M12 1a11 11 0 1 1 0 22a11 11 0 1 1 0-22']);
  waitRing.style.cssText = ring.style.cssText.replace(/color:[^;]+;/, 'color:#aab0e8;');
  waitRing.setAttribute('stroke-width', '1.6');
  waitRing.setAttribute('stroke-dasharray', '0.1 4.22');
  waitRing.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 9000, iterations: Infinity });
  pictureButton.append(ring, waitRing);
  const gearButton = make('button', ROUND + DARK);
  gearButton.setAttribute('aria-label', 'Picture panel');
  const teeth = Array.from({ length: 8 }, (_, i) => {
    const at = (far, turn) => { const angle = ((i + turn) * Math.PI) / 4; return `${(12 + far * Math.cos(angle)).toFixed(2)} ${(12 + far * Math.sin(angle)).toFixed(2)}`; };
    return `${i ? 'L' : 'M'}${at(7, -0.3)}L${at(9.8, -0.18)}L${at(9.8, 0.18)}L${at(7, 0.3)}`;
  }).join('');
  gearButton.append(drawing([`${teeth}Z`], ['M12 9a3 3 0 1 1 0 6a3 3 0 1 1 0-6z']));
  const gearDot = make('span', 'position:absolute;top:1px;right:1px;width:12px;height:12px;border-radius:6px;background:#ff7a6b;display:none;');
  gearButton.append(gearDot);
  // Computers only: a picture for every new passage, without a tap.
  const loopButton = make('button', ROUND + DARK);
  loopButton.append(drawing(['M4 11a8 8 0 0 1 13.7-5.2L20 8'], ['M20 3.5V8h-4.5'], ['M20 13a8 8 0 0 1-13.7 5.2L4 16'], ['M4 20.5V16h4.5']));
  opener.append(pictureButton, gearButton);
  // Only Firefox's own right-click menu can start a split view, and only from a real link. So on a
  // computer an unseen link lies over the picture button: a click still presses the button, and a
  // right-click offers Open Link in Split View, with the draft following it across.
  const imageLink = (css, text) => {
    const link = make('a', css, text);
    link.href = IMAGE_URL;
    link.target = '_blank';
    on(link, 'contextmenu', () => leaveDraft());
    return link;
  };
  if (DESKTOP) {
    const cover = imageLink('position:absolute;inset:0;border-radius:25px;cursor:pointer;');
    cover.tabIndex = -1;
    cover.setAttribute('aria-hidden', 'true');
    on(cover, 'click', (event) => { event.preventDefault(); pictureButton.click(); });
    const both = make('div', 'position:relative;flex:none;');
    pictureButton.replaceWith(both);
    both.append(pictureButton, cover);
    pictureCover = cover;
    opener.append(loopButton);
    gearButton.title = 'Picture panel';
    // A click that takes focus would pull the cursor out of the story mid-sentence.
    on(opener, 'mousedown', (event) => event.preventDefault());
  }
  const sheet = make('div', `position:fixed;inset:0;${DESKTOP ? 'left:auto;width:min(480px,100%);box-shadow:0 0 24px #000a;' : ''}display:none;flex-direction:column;background:#13152c;color:#fff;font:15px sans-serif;`);
  // The bar at the bottom stays put, with Send in reach of a thumb. Everything else scrolls above it.
  const bar = make('div', 'flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 14px calc(12px + env(safe-area-inset-bottom, 0px));background:#1d2040;box-shadow:0 -2px 10px #0008;z-index:1;');
  const body = make('div', 'flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:10px;padding:14px;box-sizing:border-box;');
  const status = make('div', 'line-height:1.4;max-height:5.6em;overflow:auto;');
  status.id = 'status';
  // Sections that fold. Each remembers how it was left.
  const folds = {};
  const section = (key, title, open, ...parts) => {
    const el = make('details', 'flex:none;border:1px solid #33365a;border-radius:12px;background:#181a35;');
    const line = make('summary', 'display:flex;align-items:center;gap:10px;min-height:48px;padding:0 14px;box-sizing:border-box;cursor:pointer;list-style:none;');
    const arrow = make('span', `flex:none;width:12px;color:${BUTTON_COLOUR};`);
    const hint = make('span', 'flex:1;min-width:0;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13px;color:#b9bcd6;');
    line.append(arrow, make('span', 'flex:none;max-width:70%;font-weight:600;', title), hint);
    const inside = make('div', 'display:flex;flex-direction:column;gap:10px;padding:2px 14px 14px;');
    inside.append(...parts);
    el.append(line, inside);
    const point = () => { arrow.textContent = el.open ? '▾' : '▸'; };
    const saved = load('folds', {})[key];
    el.open = saved === undefined ? open : saved;
    point();
    on(el, 'toggle', point);
    on(line, 'click', () => store('folds', { ...load('folds', {}), [key]: !el.open }));
    folds[key] = { el, hint: (text) => { hint.textContent = text; } };
    return el;
  };
  const say = (text) => { status.textContent = text; };
  const sources = make('div', ROW);
  const sceneBox = make('textarea', `${FIELD}min-height:150px;resize:none;`);
  sceneBox.id = 'scene';
  const size = make('div', 'font-size:13px;color:#b9bcd6;');
  const speechLabel = make('label', 'display:flex;gap:8px;align-items:center;');
  const mixBox = make('input', 'width:20px;height:20px;');
  mixBox.type = 'checkbox';
  const mixLabel = make('label', 'display:flex;gap:8px;align-items:center;');
  mixLabel.append(mixBox, 'Let NovelAI shuffle shots and small details between pictures');
  const speechBox = make('input', 'width:20px;height:20px;');
  speechBox.type = 'checkbox';
  speechLabel.append(speechBox, 'Leave out speech');
  const styleBox = make('input', FIELD);
  styleBox.placeholder = 'Such as watercolor, soft lighting';
  const styleLabel = make('div', '', 'Art style for this story (goes at the front of every prompt)');
  const styleHint = () => folds.style.hint(styleText() || 'none');
  // Artists use Danbooru's own spelling. Anything after a comma goes in as ordinary tags.
  const ARTISTS = ['aroma_sensei', 'beanis', 'beeeeen', 'billyhhyb', 'dandon_fuga', 'enami_katsumi', 'kinkyjimmy, realistic', 'kittew', 'meekohopanes', 'mistermagnolia',
    'ria_(baka-neearts)', 'sane-person', 'sciamano240', 'serafleur', 'smitty', 'tarakanovich', 'toxxy', 'whails', 'zoh'];
  const artistPick = make('select', `${FIELD}flex:1;min-width:0;`);
  const artistRemove = make('button', BUTTON + DARK, 'Remove');
  const artistRow = make('div', 'display:flex;gap:8px;');
  artistRow.append(artistPick, artistRemove);
  const artistNew = make('input', `${FIELD}flex:1;min-width:0;`);
  artistNew.placeholder = 'Add an artist, such as dandon_fuga';
  artistNew.enterKeyHint = 'done';
  artistNew.autocapitalize = 'none';
  const artistAdd = make('button', BUTTON + DARK, 'Add');
  const artistAddRow = make('div', 'display:flex;gap:8px;');
  artistAddRow.append(artistNew, artistAdd);
  // Every story keeps its own artists and style. The first time, it takes a copy of the ones used last, so nothing starts blank.
  const ownKey = () => { const key = storyKey(); return idHere() || key.includes('#') ? key : ''; };
  const loadOwn = (name, other) => {
    const key = ownKey();
    if (!key) return load(name, other);
    const own = load(`${name}:${key}`, undefined);
    if (own !== undefined) return own;
    const last = load(name, other);
    store(`${name}:${key}`, last);
    return last;
  };
  const storeOwn = (name, value) => {
    store(name, value);
    const key = ownKey();
    if (key) store(`${name}:${key}`, value);
  };
  let styleFor = '';
  const showStyle = () => { styleFor = storyKey(); styleBox.value = loadOwn('style', ''); showArtists(); };
  const showArtists = () => {
    const artists = loadOwn('artists', ARTISTS);
    const last = loadOwn('artist', '');
    const picked = artists.includes(last) ? last : '';
    artistPick.replaceChildren(...['', ...artists].map((name) => {
      const option = make('option', '', name || 'No artist');
      option.value = name;
      return option;
    }));
    artistPick.value = picked;
    show(artistRemove, picked ? '' : 'none');
  };
  const pickArtist = (name) => { storeOwn('artist', name); showArtists(); showSize(); };
  const addArtist = () => {
    const name = artistNew.value.replace(/[|{}[\]"]|::/g, '').replace(/^\s*artist:/i, '').split(',').map((part) => part.trim()).filter(Boolean).join(', ').toLowerCase();
    if (!name) return;
    const artists = loadOwn('artists', ARTISTS);
    if (!artists.includes(name)) storeOwn('artists', [...artists, name].sort((a, b) => a.localeCompare(b, 'en')));
    artistNew.value = '';
    pickArtist(name);
  };
  const styleText = () => join([artistPick.value && `artist:${artistPick.value}`, styleBox.value.trim().replace(/,$/, '')]);
  const versionLine = make('div', `${ROW}align-items:center;font-size:13px;color:#b9bcd6;`);
  const updateText = make('div', 'flex:1 1 100%;font-size:15px;color:#fff;display:none;');
  const updateButton = make('button', BUTTON, 'Check for updates');
  versionLine.append(make('span', '', `Version ${VERSION}${MY_COPY ? ', your copy' : ''}`), updateButton, updateText);
  const meBox = make('input', FIELD);
  const meMode = make('select', FIELD);
  for (const [value, text] of [['auto', 'Let the story decide'], ['mix', 'Random each time'], ['pov', 'Always my point of view'], ['out', 'Always a camera shot, without me'], ['with', 'Always both of us, with my face hidden'], ['in', 'Always a camera shot, with me and my face in it']]) {
    const option = make('option', '', text);
    option.value = value;
    meMode.append(option);
  }
  const frameMode = make('select', FIELD);
  for (const [value, text] of [['scene', 'Framed to suit the scene'], ['random', 'Random angles and framing'], ['off', 'Left to NovelAI']]) {
    const option = make('option', '', text);
    option.value = value;
    frameMode.append(option);
  }
  const readBox = make('select', FIELD);
  for (const [value, text] of [[3000, 'A little, about 500 words'], [12000, 'About 2,000 words'], [24000, 'About 4,000 words'], [48000, 'About 8,000 words'], [72000, 'As much as it can take, about 12,000 words']]) {
    const option = make('option', '', text);
    option.value = value;
    readBox.append(option);
  }
  const tick20 = (text) => {
    const box = make('input', 'width:20px;height:20px;flex:none;');
    box.type = 'checkbox';
    const label = make('label', 'display:flex;gap:8px;align-items:center;');
    label.append(box, text);
    return [box, label];
  };
  const [autoBox, autoLabel] = tick20('Draft by itself when NovelAI finishes writing');
  const [genBox, genLabel] = tick20('Tap Generate for me when I send a prompt');
  const banBox = make('textarea', `${FIELD}min-height:70px;`);
  banBox.placeholder = 'Such as hat, umbrella, smoking';
  banBox.autocapitalize = 'none';
  const instructionBox = make('textarea', `${FIELD}min-height:160px;`);
  instructionBox.placeholder = 'Paste the full instructions the text model should follow. This is sent as the system prompt.';
  instructionBox.autocapitalize = 'none';
  const rules = section('rules', 'Content rules', false,
    make('div', 'font-weight:600;', 'Yours to change'),
    make('div', '', 'Never write these words (commas between)'), banBox,
    make('div', 'font-weight:600;margin-top:8px;', 'Instructions sent to the text model'),
    make('div', 'opacity:0.8;font-size:13px;', 'Whatever you put here is used as the system prompt. Leave empty for a short built-in default.'),
    instructionBox);
  const settings = section('settings', 'Picture settings', false, autoLabel, genLabel, make('div', '', 'Whose view'), meMode, make('div', '', 'Story read before the scene'), readBox, make('div', '', 'My character\'s name'), meBox, make('div', '', 'Camera angles'), frameMode, mixLabel);
  const draftButton = make('button', `${BUTTON}width:100%;`, 'Draft prompt');
  const tokenButton = make('button', BUTTON + DARK, 'Token');
  const bookButton = make('button', BUTTON + DARK, 'Lorebook');
  const bookFile = make('input', 'display:none;');
  bookFile.type = 'file';
  const castRow = make('div', ROW);
  const tokenRow = make('div', 'display:none;gap:8px;');
  const tokenBox = make('input', `${FIELD}flex:1;`);
  tokenBox.type = 'password';
  tokenBox.autocomplete = 'off';
  tokenBox.placeholder = 'Paste your NovelAI API token';
  const tokenSave = make('button', BUTTON, 'Save');
  tokenRow.append(tokenBox, tokenSave);
  const draftBox = make('div', 'display:none;flex-direction:column;gap:10px;');
  const groups = make('div', 'display:flex;flex-direction:column;gap:10px;');
  const summaryBox = make('textarea', `${FIELD}min-height:90px;resize:none;`);
  summaryBox.id = 'summary';
  const keepOutBox = make('input', FIELD);
  const pushBox = make('input', `${FIELD}width:80px;`);
  pushBox.type = 'number';
  pushBox.min = '1';
  pushBox.max = '2';
  pushBox.step = '0.1';
  const pushLabel = make('label', 'display:flex;gap:8px;align-items:center;');
  pushLabel.append('Emphasis on age and clothes (1 is none)', pushBox);
  const weightRow = (text, min, max) => {
    const box = make('input', `${FIELD}width:80px;`);
    Object.assign(box, { type: 'number', min, max, step: '0.1' });
    const label = make('label', 'display:flex;gap:8px;align-items:center;');
    label.append(text, box);
    pushLabel.after(label);
    return box;
  };
  const shotBox = make('input', `${FIELD}flex:1;`);
  const shotButton = make('button', BUTTON, 'Another shot');
  const shotRow = make('div', 'display:flex;gap:8px;');
  shotRow.append(shotBox, shotButton);
  const shotWhy = make('div', '');
  const cropNote = make('div', '');
  const lookCheck = make('div', 'font-size:14px;line-height:1.4;');
  const viewRow = make('div', 'display:flex;');
  const viewButtons = [['pov', 'My view'], ['out', 'Camera shot'], ['with', 'Both of us']].map(([view, text], i) => {
    const el = make('button', '', text);
    on(el, 'click', () => switchView(view));
    viewRow.append(el);
    return { el, view, corners: ['10px 0 0 10px', '0', '0 10px 10px 0'][i] };
  });
  const memory = make('div', 'white-space:pre-wrap;');
  const whoRow = make('div', `${ROW}align-items:center;`);
  draftBox.append(whoRow, lookCheck, groups, section('camera', 'Camera', true, viewRow, shotRow, shotWhy, cropNote), section('summary', 'Summary', false, summaryBox), section('notes', 'What it took from the story', false, memory),
    section('strength', 'Keep out and emphasis', false, make('div', '', 'Keep out of the picture'), keepOutBox, pushLabel));
  const sendButton = make('button', `${BUTTON}flex:1;font-size:18px;padding:16px;`, 'Send to image page');
  const storyButton = make('button', BUTTON + DARK, 'Send story text');
  const copyButton = make('button', BUTTON + DARK, 'Copy');
  const closeButton = make('button', `${BUTTON + DARK}flex:none;width:54px;height:54px;font-size:24px;padding:0;`, '×');
  closeButton.setAttribute('aria-label', 'Close');
  const detailsButton = make('button', BUTTON + DARK, 'Copy details');
  const reportButton = make('button', BUTTON + DARK, 'Save test report');
  const newTabButton = make('button', `${BUTTON + DARK}display:none;`, 'Open a new one');
  const sendRow = make('div', 'display:flex;gap:8px;');
  sendRow.append(sendButton);
  if (!DESKTOP) sendRow.append(closeButton);
  // On a computer it closes from the top left corner, like NovelAI's own side panel.
  const caret = make('button', 'flex:none;display:flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border:0;background:none;color:#fff;cursor:pointer;');
  caret.append(drawing(['M8 4.5v15l8.5-7.5z', true]));
  caret.title = 'Close';
  caret.setAttribute('aria-label', 'Close panel');
  const topRow = make('div', 'flex:none;display:flex;align-items:center;gap:6px;padding:8px 14px 8px 4px;');
  bar.append(status, newTabButton, sendRow);
  const tools = make('div', ROW);
  tools.append(copyButton, detailsButton, bookButton, tokenButton, bookFile);
  // Forgets what's been saved or typed for this story, for when he goes back several scenes. Ages, art style and
  // every other setting stay.
  const RESET = 'Reset clothes and memory';
  const resetButton = make('button', BUTTON + DARK, RESET);
  if (DESKTOP) detailsButton.after(reportButton, resetButton);
  if (DESKTOP) topRow.append(caret, draftButton); else body.append(draftButton);
  body.append(draftBox,
    section('story', 'Story passage', false, sources, sceneBox, speechLabel, castRow, storyButton),
    section('style', 'Artist and style', false, make('div', '', 'Artist'), artistRow, artistAddRow, styleLabel, styleBox),
    settings, rules, section('tools', 'Copy, token and updates', false, tools, tokenRow, size, versionLine));
  if (DESKTOP) sheet.append(topRow);
  sheet.append(body, bar);

  // On a computer it's small, and placeNotice finds it somewhere off the picture. A phone needs the bigger buttons.
  const notice = make('div', `position:fixed;display:none;flex-direction:column;background:#13152c;color:#fff;${DESKTOP
    ? 'width:max-content;max-width:236px;gap:6px;padding:7px 9px;border-radius:9px;font:12px sans-serif;box-shadow:0 1px 8px #0008;'
    : 'right:10px;left:10px;top:10px;gap:10px;padding:14px;border-radius:12px;font:15px sans-serif;box-shadow:0 2px 14px #000a;'}`);
  notice.id = 'notice';
  const NOTICE_BUTTON = DESKTOP ? `${BUTTON}font-size:12px;padding:4px 9px;border-radius:7px;cursor:pointer;` : BUTTON;
  // Focus lands here for a moment to put the phone's keyboard away. It's read-only, so it can't open one.
  const parking = make('input', 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;');
  parking.readOnly = true;
  parking.inputMode = 'none';
  parking.tabIndex = -1;
  parking.setAttribute('aria-hidden', 'true');
  // For news that needs nothing from him: one small line, off the picture, that clicks pass straight through.
  const whisper = make('div', 'position:fixed;display:none;padding:4px 10px;border-radius:11px;background:#1d2040;color:#cfd2ee;font:12px/14px sans-serif;white-space:nowrap;pointer-events:none;');
  whisper.id = 'whisper';
  root.append(parking, opener, sheet, whisper, notice);

  // With a draft, the prompt is its tags and summary. Without one, it's the passage itself.
  // Copying puts everything in one text, split with | when there are two or more
  // people. Sending gives each person their own character box.
  let draft = null; // { tags, left, people: [{ name, tags, left }] }
  let draftLog = 'none';
  let draftRun = 0;
  let draftedAt = 0;
  let draftedText = ''; // the story as it stood when the draft was made
  let draftedPassage = '';
  const join = (parts) => parts.filter(Boolean).join(', ');
  // Ages are kept per story, so each one only needs setting once.
  const ageKey = () => `ages:${address()}`;
  const castMember = (name) => sameName(cast, name);
  const ageOf = (person) => {
    const known = castMember(person.name);
    return load(ageKey(), {})[(known || person).name] || (known && known.age) || 0;
  };
  const MATURE = /^mature (?:fe)?male$/; // makes people look far older than they are
  // Ages in words, which would argue with an age that's been set.
  const AGED = /\byears?[- ]old\b|\b(?:teen\w*|twenties|thirties|forties|fifties|sixties|seventies|eighties|\d0s)\b|\bmiddle[- ]aged?\b/;
  // Sour faces take over a picture, so one is enough and it goes in weakly.
  const SOUR = /\b(?:frown\w*|scowl\w*|(?<!sun )glar(?:e|es|ing)|ang(?:er|ry)|annoy\w*|irritat\w*|upset|grumpy|sulk\w*|sullen|stern|serious|furrowed|displeased|unimpressed|miserable|gloomy expression)\b/;
  const oneSour = () => {}; // previously limited sour expressions; now handled in instructions if wanted
  // A person's tags, with age and clothes together under NovelAI's emphasis.
  const wornBy = (person) => {
    const known = castMember(person.name);
    const usual = (known && known.set && known.set.clothes) || [];
    return person.tags.filter((tag) => GARMENT.test(tag) || usual.includes(tag) || (person.worn || []).includes(tag));
  };
  const looksOf = (person) => {
    const { looks = [] } = (castMember(person.name) || {}).set || {};
    return person.tags.filter((tag) => looks.includes(tag) && !PEOPLE.test(tag) && tag !== 'adult' && !AGED.test(tag));
  };
  // ---- Under-18s are never sexual ----
  // Nothing here runs unless somebody under 18 is in the picture.
  const YOUNG = /\b(?:loli\w*|shota\w*|child(?:ren)?(?!['’]s)|kids?|toddlers?|preteens?|teen(?:s|age|ager|agers)?|underaged?|(?:elementary|middle|high) ?school(?:ers?| students?| girls?| boys?)|(?:[1-9]|1[0-7]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven)teen)[- ]years?[- ]old(?=\s*(?:$|[^\w\s]|(?:the|boy|girl|child|kid|son|daughter|sister|brother|student|pupil|male|female|man|woman)\b)))\b/i;
  const SEXUAL = /\b(?:nsfw|sex|sexual\w*|sexy|sexily|erotic\w*|hentai|ecchi|porn\w*|lewd\w*|seduc\w*|arous\w*|horny|lust(?:ful\w*|ing)?|nud(?:e|es|ity)|naked\w*|topless(?! male)|bottomless|undress\w*|stripping|striptease|lingerie|underwear|panties|panty(?!hose)\w*|bra|bras|thong|g-string|boxers|briefs|negligee|garter (?:belt|straps)|no (?:bra|panties|pants)|upskirt|cameltoe|crotch\w*|nipples?|areolae?|penis\w*|erection|testicles|puss(?:y|ies)|vagina\w*|clitoris|anus|anal|genital\w*|pubic hair|cum(?:shots?|ming|dump)?|precum|semen|ejaculat\w*|orgasm\w*|ahegao|moan\w*|masturbat\w*|fingering|fellatio|cunnilingus|oral|deepthroat|irrumatio|paizuri|(?:hand|foot|blow|thigh)job|intercourse|penetrat\w*|insertion|futa\w*|clitoral|pasties|censored|uncensored|\w* ?censor(?:ing)?|exhibitionism|voyeurism|prostitut\w*|strippers?|incest|twincest|(?:dry |table |pillow )?humping|straddl\w*|grinding|bulge|pee(?:ing)?|in heat|aphrodisiac|tentacles?|chastity (?:cage|belt)|fucked silly|(?:butt|tail|hair|tongue|pec|boot|shoe|tentacle|glans)job|(?:upright |reverse )straddle|sexting|slave|spread (?:toes|armpit)|toe sucking|virgin (?:killer|destroyer) \w+|(?:breast|nipple)less clothes|creampie|bukkake|gangbang|threesome|doggystyle|missionary|cowgirl position|girl on top|mak(?:e|es|ing) love|grop\w*|molest\w*|rap(?:e|ed|es|ing)|bdsm|bondage|condoms?|dildo|vibrator|(?:ass|breast|crotch|hip|thigh|foot) (?:focus|grab|press)|(?:grabbing|presenting) (?:own |another's )?(?:ass|breasts?)|spread (?:legs|ass)|bed invitation)\b/i;
  // On an adult these prove nothing, so they only count on somebody under 18.
  const REVEALING = /\b(?:breasts?|cleavage|(?:side|under)boob|ass|butt|thighs?|midriff|navel|groin|curvy|wide hips|bikini|crop top|micro\w+|see-through|topless male|bare (?:chest|back|legs|shoulders)|(?:un(?:buttoned|zipped|done|tied)|open|torn|ripped|lifted) (?:\w+ )?(?:shirt|blouse|top|dress|skirt|pants|shorts|clothes)|(?:shirt|blouse|top|dress|skirt|pants|shorts|clothes) (?:lift|pull|up|down|open|aside|(?:pulled|hiked|rolled|ridden|bunched|pushed) (?:up|down|open|aside)))\b/i;
  const isYoung = (person) => (ageOf(person) > 0 && ageOf(person) < 18) || (person.tags || []).some((tag) => YOUNG.test(tag));
  const decent = (person) => (isYoung(person) ? { ...person, tags: person.tags.filter((tag) => !SEXUAL.test(tag) && !REVEALING.test(tag)) } : person);
  // The reason this picture can't be made, or nothing. It reads the prompt exactly as it would be sent.
  const youngProblem = () => {
    const text = promptText().replace(/-\d*\.?\d+::[^:]*::/g, ' ');
    const drawn = draft ? draft.people : cast.filter((person) => person.on || person.near);
    const me = meBox.value.trim();
    const young = [...drawn, ...(draft ? childHere : []), ...((draft && draft.gone) || []).map((item) => item.person), ...(me ? [{ name: me }] : [])].filter(isYoung);
    if (!young.length && !YOUNG.test(text)) return '';
    const onlyYoung = !!draft && drawn.every(isYoung);
    const bare = !!draft && drawn.some((person) => isYoung(person) && person.bare && !person.tags.some((tag) => COVERS.test(tag)));
    return bare || SEXUAL.test(text) || (onlyYoung && REVEALING.test(text)) ? 'Not sent. Somebody under 18 is in this picture, and it has nudity or sexual content in it.' : '';
  };
  const stopYoung = () => {
    const problem = youngProblem();
    if (!problem) return false;
    say(problem);
    if (sheet.style.display === 'none') showNotice(problem);
    return true;
  };
  // What a person never looks like, from the Avoid line in the lorebook. It goes in their own box, so nobody
  // else loses it. A tag added by hand wins, and nothing is said about a face that's turned away.
  const AVOID_WEIGHT = -1; // the same as the picture-wide box; at -0.5 her forehead still showed
  const AWAY = /\b(?:from behind|facing away|head out of frame)\b/;
  const facesAway = (person) => {
    const shots = shotOptions();
    return !!person.shadow || person.tags.some((tag) => AWAY.test(tag)) || (shots.length > 0 && shots.every((shot) => AWAY.test(shot)));
  };
  // A sentence of fixed looks that tags can't say, word for word.
  const notesFor = (person) => {
    const { notes = '' } = (castMember(person.name) || {}).set || {};
    // With the face turned away, only the sentences about it go. The rest, such as their build, still shows.
    const covered = !person.shadow && !!overOf(person);
    const seen = notes.split(/(?<=[.!?])\s+/).filter((line) => !(facesAway(person) && FACIAL.test(line)) && !(covered && /\b(?:shoulders?|arms|collarbones?)\b/i.test(line))).join(' ');
    return isYoung(person) && (SEXUAL.test(seen) || REVEALING.test(seen)) ? '' : seen;
  };
  const avoidFor = (person) => {
    const { avoid = [] } = (castMember(person.name) || {}).set || {};
    const away = facesAway(person) || person.shadow;
    const { looks: usual = [] } = (castMember(person.name) || {}).set || {};
    const notNow = person.shadow ? [] : usual.filter((tag) => (HAIRDO.test(tag) || EYEWEAR.test(tag)) && !person.tags.includes(tag));
    if (person.tags.includes('hair up') && !person.shadow) notNow.push('hair down', 'ponytail', 'hair over shoulder');
    if (!person.shadow && closedOver(person)) notNow.push('open clothes', `open ${closedOver(person).split(' ').pop()}`, 'unzipped');
    if (headCovered(person) && storyHides('hair')) notNow.push('long hair', 'hair down', 'hair over shoulder');
    if (!person.shadow && overOf(person) && person.tags.some((tag) => CUT_OFF.test(tag))) return [...new Set([...avoid, ...notNow, 'sleeveless', 'bare shoulders', 'bare arms'])].filter((tag) => (CUT_OFF.test(tag) || !person.tags.includes(tag)) && !(away && FACIAL.test(tag) && !(person.shadow && CHIN.test(tag))));
    return [...new Set([...avoid, ...notNow, ...oppositesOf(person.tags)])].filter((tag) => !person.tags.includes(tag) && !(away && FACIAL.test(tag) && !(person.shadow && CHIN.test(tag))));
  };
  const personText = (someone, withKind) => {
    const person = decent(someone);
    const age = ageOf(person);
    const kind = person.tags.find((tag) => /^(?:girl|boy|other)$/.test(tag));
    const word = { girl: 'woman', boy: 'man' }[kind] || 'adult';
    const ageTags = age >= 18 ? [`${age}-year-old ${word}`, 'adult']
      : age ? [`${age} years old`] : person.tags.filter((tag) => tag === 'adult');
    const low = below(person);
    const under = underneath(person);
    const clothes = wornBy(person).filter((tag) => !hiddenSomewhere(tag) && !under(tag));
    const hood = headCovered(person);
    const inHood = (tag) => hood && (HAIRDO.test(tag) || HAIR_SHAPE.test(tag));
    const looks = looksOf(person).filter((tag) => !clothes.includes(tag) && !inHood(tag) && (withKind || !draft.tags.includes(tag)));
    const soft = looks.filter((tag) => outOfShot(tag) || (person.shadow && CHIN.test(tag)));
    const calm = Math.min(1.5, Math.max(0.3, +looksBox.value || 1));
    const weigh = (tags, weight) => (tags.length && weight !== 1 ? `${weight}::${tags.join(', ')} ::` : tags.join(', '));
    const { weights = {} } = (castMember(person.name) || {}).set || {};
    const byWeight = (tags) => [...new Set(tags.map((tag) => weights[tag] || 1))].map((own) => weigh(tags.filter((tag) => (weights[tag] || 1) === own), +(own * calm).toFixed(2)));
    const avoid = avoidFor(person);
    const rest = person.tags.filter((tag) => !looks.includes(tag) && !inHood(tag) && !under(tag) && !hiddenSomewhere(tag) && !PEOPLE.test(tag) && tag !== 'adult' && !(age && AGED.test(tag)) && !clothes.includes(tag) && (withKind || !draft.tags.includes(tag)));
    // Hair the story has put up goes in early and loud, or it's drawn loose.
    const styled = person.shadow ? [] : rest.filter((tag) => HAIRDO.test(tag));
    const strong = join([...ageTags, ...cutFirst(clothes.filter((tag) => !quietGarment(tag) && !low(tag)), person)]);
    const push = Math.min(2, Math.max(1, +pushBox.value || 1));
    const notes = notesFor(person);
    const tags = join([withKind && kind, strong && push > 1 ? `${push}::${strong} ::` : strong, weigh(styled, 1.3), ...byWeight(looks.filter((tag) => !soft.includes(tag))), ...rest.filter((tag) => !styled.includes(tag)), weigh([...clothes.filter((tag) => quietGarment(tag) || low(tag)), ...soft], Math.min(0.5, calm)), person.shadow && '-1::face, eyes, looking at viewer ::', avoid.length && `${AVOID_WEIGHT}::${avoid.join(', ')} ::`]);
    return [tags, closedNote(person) ? notes.replace(/[.\s]+$/, '') : notes, closedNote(person)].filter(Boolean).join('. ');
  };
  // The outfit of the last picture used, so an invented dress stays the same dress.
  const outfitKey = () => `outfits:${storyKey()}`;
  // How long the story was when each outfit was saved, so only what came after can change it.
  const outfitAtKey = () => `outfitAt:${storyKey()}`;
  // "Skarlette" and "Skarlette Ashcombe" are one person, even when the lorebook couldn't be read.
  const outfitName = (name) => {
    const known = castMember(name);
    const old = Object.keys(load(outfitKey(), {})).map((item) => ({ name: item }));
    return known ? known.name : (sameName(old, name) || { name }).name;
  };
  const storyNow = () => { const editor = storyEditor(); return editor ? readEditor(editor) : ''; };
  const noteOutfitAt = (name, length = storyNow().length) => store(outfitAtKey(), { ...load(outfitAtKey(), {}), [name]: length });
  // Scraps of the story from when an outfit was saved, oldest first. NovelAI only keeps the latest stretch of a long
  // story in its editor, so the opening slides away as it grows, and a retry changes the end. Only when every scrap has
  // gone from a story too short to have lost them that way has he wiped it and started something new.
  // Snippets of story, so in Violentmonkey's storage only. 0.7.29 left a copy in the page's.
  try { Object.keys(localStorage).filter((key) => key.startsWith(copyOf('outfitFrom:'))).forEach((key) => localStorage.removeItem(key)); } catch { /* switched off */ }
  const outfitFromKey = () => `outfitFrom:${storyKey()}`;
  const signs = (text) => [text.slice(0, 80), ...[9000, 7000, 5000, 4000, ...Array.from({ length: 30 }, (_, i) => 3000 - i * 100), 80].filter((back) => text.length > back + 80).map((back) => text.slice(-back, 80 - back || undefined)), ...(text.length <= 160 ? [text.slice(-80)] : [])];
  const backs = (size) => [9000, 7000, 5000, 4000, ...Array.from({ length: 30 }, (_, i) => 3000 - i * 100), 80].filter((back) => size > back + 80);
  // How much of the end he undid since those scraps were taken: nothing, or roughly how far back the latest one left is.
  const undoneSince = (from, tail, story, size) => {
    if ((tail || []).some((sign) => story.includes(sign)) || !isIn(from, story)) return 0;
    const at = from.reduce((last, sign, i) => (sign.trim() && story.includes(sign) ? i : last), -1);
    return at < 1 ? size : backs(size)[at - 1] || 0;
  };
  const WHOLE = 8000; // NovelAI shows all of a story shorter than this
  const goneFrom = (from, story, size) => !!story.trim() && !from.some((sign) => story.includes(sign)) && (size < WHOLE || story.length < size / 2);
  // What's been written since then, going by the latest scrap that's still there. A length alone is no guide once the opening has slid away.
  const since = (from, story, otherwise) => {
    for (const sign of [...(from || [])].reverse()) {
      const at = sign.trim() ? story.lastIndexOf(sign) : -1;
      if (at >= 0) return story.slice(at + sign.length);
    }
    return otherwise;
  };
  const noteOutfitFrom = (name, text = storyNow()) => { if (text.trim()) store(outfitFromKey(), { ...load(outfitFromKey(), {}), [name]: signs(text) }); };
  const anotherStory = (name, tags) => {
    const from = load(outfitFromKey(), {})[name];
    const story = storyNow();
    if (from) return goneFrom(from, story, load(outfitAtKey(), {})[name] || 0);
    return !tags.some((tag) => CLOTHING.test(tag) || KINDS.some((kind) => kind.test(tag))); // saved before this was kept, and no clothes in it
  };
  // When he undoes part of the story, whatever they put on in that part goes with it. Each picture sent and each
  // hand edit leaves a record, and the latest one whose place in the story is still there is the one that counts.
  const pastKey = () => `outfitPast:${storyKey()}`; // snippets of story, so in Violentmonkey's storage only
  const tails = (text, many = 3) => Array.from({ length: many }, (_, i) => 100 * (i + 1)).filter((back) => text.length > back + 80).map((back) => text.slice(-back, 80 - back));
  const keepRecord = (text, before, byHand) => {
    const tail = byHand ? tails(text, 20) : tails(text);
    if (!tail.length) return;
    const past = GM_getValue(pastKey(), []).filter((item) => item.tail.join() !== tail.join());
    GM_setValue(pastKey(), [{ tail, before, byHand: !!byHand, signs: signs(text), wasFrom: undoFrom, clothes: load(outfitKey(), {}), from: load(outfitFromKey(), {}), at: load(outfitAtKey(), {}) }, ...past].slice(0, 8));
  };
  let wentBack = '';
  let undoFrom = {}; // the scraps that went with the clothes from before the latest picture
  const goBack = () => {
    wentBack = '';
    const past = GM_getValue(pastKey(), []);
    const story = storyNow();
    if (!past.length || !story.trim()) return;
    // Undone: what came before it is still on the page and it isn't. With neither there, the page has only moved on.
    const undone = (item) => !item.tail.some((sign) => story.includes(sign)) && isIn(item.signs || Object.values(item.from).flat(), story);
    const now = past.findIndex((item) => !undone(item));
    if (now === 0) return;
    const back = now > 0 ? past[now] : past[past.length - 1];
    store(outfitKey(), now > 0 ? back.clothes : back.before);
    // Whatever the page still tells after that point is read again, so clothes put on before it aren't lost.
    GM_setValue(outfitFromKey(), now > 0 ? back.from : Object.fromEntries(Object.keys(back.at).map((name) => [name, isIn((back.wasFrom || {})[name], story) ? back.wasFrom[name] : [story.slice(0, 80)]])));
    store(outfitAtKey(), back.at);
    GM_setValue(pastKey(), now > 0 ? past.slice(now) : []);
    wentBack = '\nYou went back in the story, so their clothes went back too.';
  };
  // What they had on before the nightwear or swimwear, for when they just get dressed again.
  const dayKey = () => `outfitDay:${storyKey()}`;
  const FOR_A_WHILE = /\b(?:pajamas|nightgown|swimsuit|bikini|bathrobe|towel)$/;
  let draftedLength = 0; // anything after this wasn't in the draft, so it can still change what they wear
  const rememberOutfits = () => {
    if (!draft) return;
    const { NAME: copied, ...saved } = load(outfitKey(), {}); // NAME was a line of the form, saved by older versions
    const before = { ...saved };
    undoFrom = GM_getValue(outfitFromKey(), {});
    for (const name of Object.keys(saved)) if (anotherStory(name, saved[name])) delete saved[name];
    // The player's clothes count even in a picture they're not in, when the story says what they have on.
    const unseen = draft.me && draft.me.told && !draft.people.includes(draft.me) ? [draft.me] : [];
    for (const person of [...draft.people, ...unseen]) {
      const known = castMember(person.name);
      const everyday = (known && known.set && known.set.clothes) || [];
      const clothes = wornBy(person).filter((tag) => !(person.altered || []).includes(tag)); // a scuff isn't an outfit
      const name = outfitName(person.name);
      if (!clothes.length) continue; // an outfit is only forgotten when another one replaces it
      if (clothes.length === everyday.length && clothes.every((tag) => everyday.includes(tag))) delete saved[name];
      else saved[name] = clothes;
      const was = before[name] || [];
      if (clothes.some((tag) => FOR_A_WHILE.test(tag)) && was.length && !was.some((tag) => FOR_A_WHILE.test(tag))) store(dayKey(), { ...load(dayKey(), {}), [name]: was });
      noteOutfitAt(name, draftedLength);
      noteOutfitFrom(name, storyNow().slice(0, draftedLength));
    }
    store(outfitKey(), saved);
    keepRecord(storyNow().slice(0, draftedLength), before);
    lastFraming = field(shotBox).replace(/^\|\||\|\|$/g, '').split('|').map((shot, i, all) => (all.length > 1 ? `(${i + 1}) ${shot.trim()}` : shot)).join(' ').replace(/0\.\d::| ::/g, '');
    rememberPicture();
  };
  // ---- Not the same picture twice ----
  // What the last few pictures showed, kept per story in Violentmonkey's storage only, so the next can show something else.
  const shownKey = () => `shown:${storyKey()}`;
  const shownBefore = () => { const list = GM_getValue(shownKey(), []); const story = storyNow(); return (Array.isArray(list) ? list : []).filter((item) => !item.from || item.from.slice(-20).some((sign) => sign.trim() && story.includes(sign))).filter((item) => !item.from || !goneFrom(item.from, story, item.at || 0)); };
  const STANCE = /^(?:sitting|standing|lying|kneeling|squatting|crouching|leaning|walking|running|driving|swimming|sleeping)\b/; // where someone is, more than what they do
  const deedsOf = (person) => {
    const { looks = [] } = (castMember(person.name) || {}).set || {};
    const worn = wornBy(person);
    return person.tags.filter((tag) => !looks.includes(tag) && !worn.includes(tag) && !PEOPLE.test(tag) && !/^(?:adult|tall (?:fe)?male)$|\b(?:hair|eyes|skin|breasts)$/.test(tag) && !AGED.test(tag));
  };
  const rememberPicture = () => {
    if (!draft) return;
    const now = { at: draftedLength, from: signs(storyNow().slice(0, draftedLength)), summary: summaryBox.value.trim().slice(0, 400), did: [...new Set([...draft.people.filter((person) => !person.shadow).flatMap(deedsOf), ...draft.tags])].slice(0, 40), framed: lastFraming.slice(0, 400), faces: [...new Set(draft.shots.flatMap((shot) => shot.face))].slice(0, 6) };
    const before = shownBefore();
    if (before.length && before[0].summary === now.summary && before[0].did.join() === now.did.join()) return; // the same draft sent again
    GM_setValue(shownKey(), [now, ...before].slice(0, 4));
  };
  const NAMES_CLOTHES = /\b(?:(?:rain|over)?coat|jacket|blazer|cardigan|sweater|jumper|hood(?:ie)?|turtleneck|shirt|blouse|vest|suit|tuxedo|(?:mini|sun)?dress|gown|robe|nightgown|jumpsuit|kimono|skirt|pants|trousers|jeans|shorts|uniform|cloak|cape|gloves?|boots?|shoes?|heels|hat|scarf|holster|swimsuit|bikini|pyjamas|pajamas)s?\b/i;
  const newMoment = () => {
    const shown = shownBefore();
    if (!shown.length) return [];
    return [`Pictures already made from this story, newest first:\n${shown.map((item, i) => `${i + 1}. ${item.summary && !NAMES_CLOTHES.test(item.summary) ? item.summary : item.did.filter((tag) => !NAMES_CLOTHES.test(tag)).slice(0, 14).join(', ')}${item.framed && i < 2 ? ` Framed: ${item.framed.split('; or ').map((shot, n, all) => (all.length > 1 ? `(${n + 1}) ${shot}` : shot)).join(' ')}.` : ''}`).join('\n')}
This one must look clearly different from all of them at a glance, so settle that before the Now line. First look for a movement, a gesture, a look or something being handled in The moment to draw that they haven't shown. If there isn't one, take it from Leading up to it. If that is only talk and thought too, take the latest one from Just before that they haven't shown, or give the person a small natural movement that suits what they are saying and where they are, such as turning round, getting up, reaching for something, or looking at what they are talking about. Only pick a moment from the same place as now, in the clothes they are wearing now. Never bring back something the story has since put down, put away or finished with. Then make Now, Mood, Tags, Summary, Shot and Character lines all describe that one moment. Place, Earlier, State and Outfit stay true to the end of the scene. Don't repeat the body position, the place of the hands, the expression or the framing of the pictures above unless the newest sentences say it again in so many words. The strongest picture may be led by something other than a face, such as what is in their hands, what they are looking at, or how the place looks around them, with the person still in it.`];
  };
  // The draft tends to hang on to a pose. One that was in both of the last two pictures goes, unless this passage says it.
  const stalePoses = (answer, scene, list) => {
    const [last, previous] = shownBefore();
    if (!previous) return;
    const name = (tag) => list.exact(tag) || tag;
    const isAction = actionsIn(list);
    const shownIn = (item, tag) => [...item.did, ...item.faces].some((other) => name(other) === tag);
    const story = storyNow();
    const news = since(last.from, story, scene); // only what's been written since the last picture
    const words = new Set((news.toLowerCase().match(/[a-z]+/g) || []).map(stem));
    const said = (tag) => tag.split(' ').every((word) => /^(?:on|in|to|own|the|at|of|with|up|down)$/.test(word) || words.has(stem(word)));
    const old = (tag) => shownIn(last, name(tag)) && shownIn(previous, name(tag)) && !said(name(tag));
    const groups = [answer, ...answer.people, ...answer.shots, ...answer.moods, ...answer.shots.map((shot) => ({ get tags() { return shot.face; }, set tags(tags) { shot.face = tags; } }))];
    const freshFace = groups.some((group) => group.tags.some((tag) => isFace(tag) && !old(tag)));
    const looks = cast.flatMap((person) => (person.set || {}).looks || []);
    const goes = (tag) => !looks.includes(tag) && !STANCE.test(name(tag)) && old(tag) && (isFace(tag) ? freshFace : isAction(name(tag)) || /^(?:holding|head|hands?|arms?|smoking|crossed) ?/.test(name(tag)));
    for (const group of groups) group.tags = group.tags.filter((tag) => !goes(tag));
  };
  // Negative emphasis does the job of Undesired Content from inside the prompt.
  const keepOut = () => {
    const worn = draft.people.some((person) => person.tags.some((tag) => /uniform/.test(tag)));
    const tags = splitTags(keepOutBox.value).filter((tag) => !(worn && tag === 'school uniform'));
    return tags.length ? `-1::${tags.join(', ')} ::` : '';
  };
  const field = (box) => box.value.trim().replace(/,$/, '');
  // Things mentioned in passing go near the end and weakly, or they take over.
  const faintText = () => {
    const tags = draft.tags.filter((tag) => draft.faint.includes(tag) && !hiddenSomewhere(tag));
    // The lone comma is an empty choice, so they turn up in some pictures only.
    return tags.length ? (mixBox.checked ? `||0.5::${tags.join(', ')} ::|,||` : `0.5::${tags.join(', ')} ::`) : '';
  };
  // Describing something the shot can't show makes NovelAI change the shot. Each drafted
  // shot lists what it hides, so a tag goes only to the shots that can show it.
  const shotOptions = () => {
    const text = field(shotBox);
    return /^\|\|.*\|\|$/.test(text) ? text.slice(2, -2).split('|') : [text];
  };
  // Who they are and what covers them always stays, whatever the draft says.
  const canHide = (tag) => draft.faint.includes(tag) || draft.people.some((person) => {
    const { looks = [], clothes = [] } = (castMember(person.name) || {}).set || {};
    return !looks.includes(tag) && (clothes.includes(tag) || (person.worn || []).includes(tag));
  });
  const ALWAYS = /\b(?:hair|adult)\b/;
  // How far down the body a shot reaches, by the tightest distance it names.
  const reach = (shot) => [/close-?up/, /portrait|head and shoulders/, /upper body/, /cowboy shot/].findIndex((test) => test.test(shot));
  // Boots that come up the leg are seen well before the feet are, and sooner still on somebody sitting down.
  const upTheLeg = (person) => person.tags.some((tag) => /^(?!.*\bstrap)(?:.* )?(?:thigh[- ]?(?:high )?boots|thigh-?highs|over-?knee \w+|stockings|pantyhose|tights)$/.test(tag)
    || (/\b(?:knee boots|knee-?highs|kneehighs)$/.test(tag) && person.tags.some((pose) => /^(?:sitting|kneeling|squatting|crouching|lying|seiza|wariza)\b/.test(pose))));
  const LEGWEAR = /\b(?:boots|footwear|thigh-?highs|over-?knee \w+|stockings|pantyhose|tights|knee-?highs|kneehighs)$/;
  const onTheLeg = (tag) => LEGWEAR.test(tag) && draft.people.some((person) => person.tags.includes(tag) && upTheLeg(person));
  const placeOf = (tag) => Math.min(roughPlace(tag), onTheLeg(tag) ? 3 : 9);
  const roughPlace = (tag) => {
    const places = draft.places || {};
    if (tag in places) return places[tag];
    const near = Object.keys(places).filter((item) => ` ${tag} `.includes(` ${item} `)).sort((a, b) => b.length - a.length)[0];
    return near && !CHANGED.test(tag) ? places[near] : 0;
  };
  const CHANGED = / (?:up|down|open|aside)$/;
  const beyond = (shot, tag) => reach(shot) >= 0 && placeOf(tag) > reach(shot);
  // A garment is never dropped, or they'd be drawn without it. Out of frame, it only goes quiet.
  // In the shot's own text nobody owns it, so a lorebook detail such as a high collar gets lost or lands on someone else.
  const FOOT = /\b(?:heels?|shoes?|boots?|footwear|sandals?|sneakers|loafers|flats|mules|clogs|socks?)$/;
  const fromBook = (tag) => draft.people.some((person) => (draft.people.length > 1 || bookClothes(person).includes(tag)) && wearing(person, tag));
  const garment = (tag) => (GARMENT.test(tag) || COVERS.test(tag) || (fromBook(tag) && (!FOOT.test(tag) || draft.people.length > 1))) && !CHANGED.test(tag);
  const quietGarment = (tag) => !(draft.people.length === 1 && BODY.test(tag) && placeOf(tag) <= 1) && (garment(tag) || noRoom(tag)) && (FOOT.test(tag) && !onTheLeg(tag) && draft.people.length > 1 ? shotOptions().some((shot) => beyond(shot, tag)) : shotOptions().every((shot) => beyond(shot, tag)));
  const ofFace = (tag) => (FACIAL.test(tag) || /\bearrings?$/.test(tag)) && draft.people.some((person) => fixedLook(person, tag));
  const showsFace = (shot) => !!shot && !/\bwide shot\b/.test(shot) && !faceless({ tags: [shot] });
  const listed = (i, tag) => beyond(shotOptions()[i] || '', tag) || !(ofFace(tag) && showsFace(shotOptions()[i])) && ((draft.hides || [])[i] || []).some((item) => item === tag || (item.includes(' ') && tag.includes(item)));
  // If no shot has room for something they're wearing, leaving it out lets NovelAI make up its own, such as
  // court shoes for thigh boots. And a shot that names no distance may well show it.
  // Somebody the draft wrote no Outfit line for is in their lorebook clothes, and those count as worn too.
  const bookClothes = (person) => ((castMember(person.name) || {}).set || {}).clothes || [];
  const wearing = (person, tag) => (person.worn || []).includes(tag) || (person.tags.includes(tag) && bookClothes(person).includes(tag));
  const wears = (tag) => draft.people.some((person) => wearing(person, tag));
  const noRoom = (tag) => wears(tag) && shotOptions().every((shot, i) => listed(i, tag));
  // The draft can misjudge a shot, so a look only goes quiet, and only when no shot shows it.
  const outOfShot = (tag) => !ALWAYS.test(tag) && shotOptions().every((shot, i) => listed(i, tag));
  const cutOff = (i, tag) => listed(i, tag) && !noRoom(tag) && !(wears(tag) && reach(shotOptions()[i] || '') < 0) && !PEOPLE.test(tag) && !ALWAYS.test(tag) && !garment(tag) && canHide(tag);
  const hiddenSomewhere = (tag) => shotOptions().some((shot, i) => cutOff(i, tag));
  const everyTag = () => [...new Set([...draft.people.flatMap((person) => person.tags), ...draft.tags.filter((tag) => !draft.faint.includes(tag))])];
  const shotText = () => {
    const push = Math.min(2, Math.max(1, +shotPushBox.value || 1));
    const partly = everyTag().filter(hiddenSomewhere);
    const options = shotOptions().map((shot, i) => {
      const parts = shot.split(',').map((part) => part.trim()).filter(Boolean);
      const seen = partly.filter((tag) => !cutOff(i, tag) && !parts.includes(tag));
      // Framing gets more push than the clothes, or the clothes win.
      const firm = parts.filter((part) => FIRM.test(part) || (draft.near && /^(?:foreshortening|hand focus)$/.test(part)));
      return join([firm.length && push > 1 ? `${push}::${firm.join(', ')} ::` : firm.join(', '), ...parts.filter((part) => !firm.includes(part)), ...seen, reach(shot) >= 0 && !/full body|wide shot/.test(shot) && '-1::full body ::']);
    });
    return options.length > 1 ? `||${options.join('|')}||` : options[0];
  };
  const FIRM = /^(?:(?:very )?wide shot|full body|cowboy shot|upper body|portrait|head and shoulders|close-?up|straight-on|dutch angle|three quarter view|profile|from (?:above|below|side|behind|outside)|(?:low|high) angle)$/;
  // Every shot shares the summary, so anything a shot hides comes out of it.
  const summaryText = () => everyTag().filter(hiddenSomewhere).reduce((text, tag) => {
    const words = `(?:(?:an?|her|his|their) )?${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`;
    return text.replace(new RegExp(`(?:,? and|,|,? with) ${words}`, 'gi'), '').replace(new RegExp(`\\b${words}(?:,| and) (?=an? |her |his |their )`, 'gi'), '');
  }, summaryBox.value.trim());
  // Where they are goes near the front with a little push, or a window becomes a room.
  const sceneText = () => {
    const tags = draft.tags.filter((tag) => !draft.faint.includes(tag) && !hiddenSomewhere(tag));
    const spot = tags.filter((tag) => (draft.spot || []).includes(tag));
    if (!spot.length) return tags;
    const first = tags.filter((tag) => PEOPLE.test(tag) || /^(?:solo|pov)$/.test(tag));
    return [...first, `1.2::${spot.join(', ')} ::`, ...tags.filter((tag) => !first.includes(tag) && !spot.includes(tag))];
  };
  const baseText = (extra) => join([styleText(), ...sceneText(), extra, shotText(), summaryText(), faintText(), keepOut()]);
  const promptText = () => {
    if (!draft) return join([styleText(), sceneBox.value.trim()]);
    const people = draft.people.filter((person) => person.tags.length);
    if (people.length === 1) return baseText(personText(people[0], false));
    return [baseText(''), ...people.map((person) => personText(person, true))].join(' | ');
  };
  const boxes = () => {
    if (!draft) return { base: promptText(), people: [] };
    const people = draft.people.filter((person) => person.tags.length).map((person) => ({
      kind: person.tags.includes('girl') ? 'Female' : person.tags.includes('boy') ? 'Male' : 'Other',
      text: personText(person, true),
    }));
    return { base: baseText(''), people };
  };
  // Says so when the lorebook asks for something that can't work, instead of leaving him to spot it in a picture.
  // Pieces of an outfit that no tag in it gives a color. "Red dress, short dress" is fine: the dress has one.
  const noColour = (outfit) => {
    const colour = /\b(?:black|white|gr[ae]y|blue|navy|aqua|red|green|brown|tan|yellow|pink|purple|orange|beige|gold|silver|multicolored|two-tone|plaid|camouflage|print)\b/;
    const kind = (tag) => (tag.match(/\b(?:boots|shoes|heels|sandals|sneakers|loafers|footwear)$/) ? 'footwear' : (tag.match(/\b(dress|gown|skirt|shirt|blouse|pants|shorts|jacket|coat|hoodie|sweater|cardigan|cloak|cape|robe|gloves|thighhighs|pantyhose|scarf|necktie|hat)$/) || [])[1] || '').replace('gown', 'dress');
    const known = new Set(outfit.filter((tag) => colour.test(tag)).map(kind));
    const seen = new Set();
    return outfit.filter((tag) => kind(tag) && !known.has(kind(tag)) && !seen.has(kind(tag)) && seen.add(kind(tag)));
  };
  const lorebookCheck = () => {
    const list = loadTagList();
    return draft.people.map((person) => {
      const { looks = [], clothes = [], outfits = [], avoid = [] } = (castMember(person.name) || {}).set || {};
      const unknown = [...new Set([...looks, ...clothes, ...outfits.flat(), ...avoid])].filter((tag) => !list.exact(tag) && !PEOPLE.test(tag));
      return unknown.length ? `${person.name}'s Image tags have words that aren't tags, so NovelAI may ignore them: ${unknown.map((tag) => { const near = splitGarment(tag, list).tags.filter((other) => other !== tag).join(', ') || list.nearest(tag); return near ? `${tag} (try ${near})` : tag; }).join('; ')}.` : '';
    }).concat(draft.people.map((person) => {
      const { clothes = [], outfits = [] } = (castMember(person.name) || {}).set || {};
      const plain = [...new Set([clothes, ...outfits].flatMap(noColour))];
      return plain.length ? `${person.name}'s Image tags give no color for: ${plain.join(', ')}. NovelAI picks a new one each time, so add one, such as ${/^(?:.* )?(?:boots|shoes|heels|sandals|sneakers|loafers)$/.test(plain[0]) ? 'black footwear' : `black ${plain[0].split(' ').pop()}`}.` : '';
    })).filter(Boolean).join(' ');
  };
  const showSize = () => {
    const shots = draft ? shotOptions() : [];
    const never = draft ? everyTag().filter((tag) => shots.every((shot, i) => cutOff(i, tag))) : [];
    const some = draft ? everyTag().filter((tag) => hiddenSomewhere(tag) && !never.includes(tag)) : [];
    const quiet = draft ? draft.people.flatMap((person) => [...wornBy(person).filter(quietGarment), ...looksOf(person).filter(outOfShot)]) : [];
    lookCheck.textContent = draft ? lorebookCheck() : '';
    show(lookCheck, lookCheck.textContent ? 'block' : 'none');
    const kept = draft ? draft.people.map((person) => [person.name, avoidFor(person)]).filter(([, tags]) => tags.length) : [];
    cropNote.textContent = [...kept.map(([name, tags]) => `Kept out of ${name}'s box: ${tags.join(', ')}.`), quiet.length && `Turned right down, as the shot can't show them: ${quiet.join(', ')}.`, never.length && `Out of frame, so left out: ${never.join(', ')}.`, some.length && `Only in the shots that show it: ${some.join(', ')}.`].filter(Boolean).join(' ');
    folds.camera.hint(field(shotBox).replace(/\|\|/g, ''));
    folds.summary.hint(summaryBox.value.trim());
    folds.story.hint(sceneBox.value.trim());
    folds.strength.hint(keepOutBox.value.trim());
    styleHint();
    const tokens = Math.ceil(promptText().length / 4);
    size.textContent = `About ${tokens} tokens. Room for 1,471 on V5 Full, 703 on V5 Curated, about 505 on V4.5.`;
  };

  const showGroup = (group) => {
    const chip = (text, css, action) => {
      const el = make('button', `font:15px sans-serif;padding:9px 12px;border-radius:18px;${css}`, text);
      on(el, 'click', () => { action(); showDraft(); });
      return el;
    };
    const chips = make('div', ROW);
    group.tags.sort((a, b) => PEOPLE.test(b) - PEOPLE.test(a));
    chips.append(...group.tags.map((tag) => chip(`${tag}${group.faint && group.faint.includes(tag) ? ' (faint)' : ''} ×`, `border:0;${DARK}`, () => {
      group.tags = group.tags.filter((item) => item !== tag);
    })));
    const dashed = `border:1px dashed ${BUTTON_COLOUR};background:none;color:${BUTTON_COLOUR};`;
    const swaps = group.loose.filter((item) => item.near && group.tags.includes(item.tag) && !group.tags.includes(item.near));
    if (swaps.length) chips.append(make('div', 'width:100%;', 'Kept as written. Tap to swap for the nearest Danbooru tag.'));
    chips.append(...swaps.map((item) => chip(`${item.tag} → ${item.near}`, dashed, () => {
      group.tags = group.tags.map((tag) => (tag === item.tag ? item.near : tag));
      if (group.faint && group.faint.includes(item.tag)) group.faint.push(item.near);
    })));
    if (group.left.length) chips.append(make('div', 'width:100%;', 'Left out. Tap to add.'));
    chips.append(...group.left.map((tag) => chip(`${tag} +`, dashed, () => {
      group.left = group.left.filter((other) => other !== tag);
      addTag(group, tag);
    })));
    const addBox = make('input', FIELD);
    addBox.placeholder = 'Add a tag, then press Enter';
    addBox.enterKeyHint = 'done';
    const addTyped = () => {
      for (const tag of splitTags(addBox.value)) addTag(group, loadTagList().exact(tag) || tag);
      addBox.value = '';
    };
    on(addBox, 'keydown', (event) => {
      if (event.key !== 'Enter') return;
      addTyped();
      showDraft();
    });
    on(addBox, 'change', addTyped); // left without pressing Enter
    const key = group.name ? `person:${group.name}` : 'scene';
    const fold = (...parts) => {
      const el = section(key, group.name || 'Scene tags', true, ...parts);
      folds[key].hint(`${group.tags.length} tag${group.tags.length === 1 ? '' : 's'}`);
      return [el];
    };
    chips.prepend(make('div', 'width:100%;color:#b9bcd6;', 'Tap a tag to remove it.'));
    if (!group.name) return fold(chips, addBox);
    const ageBox = make('input', `${FIELD}width:90px;`);
    ageBox.type = 'number';
    ageBox.min = '1';
    ageBox.value = ageOf(group) || '';
    on(ageBox, 'input', () => {
      const known = castMember(group.name);
      store(ageKey(), { ...load(ageKey(), {}), [(known || group).name]: Math.floor(+ageBox.value) || 0 });
      showSize();
    });
    const ageLabel = make('label', 'display:flex;gap:8px;align-items:center;font-weight:400;');
    ageLabel.append('Age', ageBox);
    // What they have on, saved for this story. Emptying it goes back to their everyday clothes.
    const wearBox = make('input', FIELD);
    wearBox.placeholder = 'Such as black dress, high heels';
    wearBox.value = wornBy(group).join(', ');
    on(wearBox, 'change', () => {
      const known = castMember(group.name);
      const name = outfitName(group.name);
      const old = wornBy(group);
      const typed = splitTags(wearBox.value).map((tag) => loadTagList().exact(tag) || tag);
      const { NAME: copied, ...saved } = load(outfitKey(), {}); // NAME was a line of the form, saved by older versions
      const before = { ...saved };
      undoFrom = GM_getValue(outfitFromKey(), {});
      if (typed.length) saved[name] = typed; else delete saved[name];
      store(outfitKey(), saved);
      noteOutfitAt(name);
      noteOutfitFrom(name);
      keepRecord(storyNow(), before, true);
      const worn = typed.length ? typed : ((known && known.set && known.set.clothes) || []);
      group.tags = [...new Set([...group.tags.filter((tag) => !old.includes(tag)), ...worn])];
      group.worn = worn;
      showDraft();
    });
    return fold(ageLabel, make('div', 'font-weight:400;', 'Wearing now (saved until the story changes it)'), wearBox, chips, addBox);
  };
  // ---- Taking somebody out of the picture, and putting them back ----
  const MAN = { boy: 'man|boy|guy|men', girl: 'woman|girl|lady|women', other: 'person|figure' };
  const kindIn = (person) => ['girl', 'boy', 'other'].find((kind) => person.tags.includes(kind)) || 'other';
  // Tells words about one person from words about somebody else in the same picture.
  const wordsAbout = (person, company) => {
    const named = (who) => new RegExp(`\\b${asPattern(who.name.split(' ')[0])}\\b`, 'i');
    const own = (who) => new Set(who.tags.flatMap((tag) => tag.toLowerCase().match(/[a-z]{4,}/g) || []).filter((word) => !/^(?:adult|looking|hair|eyes|with)$/.test(word)));
    const kind = new RegExp(`\\b(?:${MAN[kindIn(person)]})\\b`, 'i');
    const alike = company.filter((other) => kindIn(other) === kindIn(person));
    const score = (who, text) => [...own(who)].filter((word) => new RegExp(`\\b${word}\\b`, 'i').test(text)).length;
    const him = (text) => named(person).test(text) || (kind.test(text) && !alike.some((other) => named(other).test(text) || score(other, text) >= score(person, text)));
    const pronoun = { girl: '|she|her', boy: '|he|him' };
    const others = (text) => VIEWER.test(text) || company.some((other) => named(other).test(text) || (kindIn(other) !== kindIn(person) && new RegExp(`\\b(?:${MAN[kindIn(other)]}${pronoun[kindIn(other)] || ''})\\b`, 'i').test(text)) || (alike.includes(other) && kind.test(text) && !him(text)));
    return { him, others };
  };
  const cutFrom = (text, { him, others }) => text.split(/(?<=[.!?])\s+/).map((line) => {
    if (!him(line)) return line;
    if (!others(line)) return '';
    const parts = line.replace(/[.!?]+$/, '').split(/(,?\s+(?=(?:while|whereas|as|and|with|but|where)\b)|,\s+)/);
    let kept = '';
    let cutting = false;
    for (let i = 0; i < parts.length; i += 2) {
      const part = parts[i];
      if (him(part) && !others(part)) { cutting = true; continue; }
      // What follows him is still about him, until somebody else comes up.
      if (cutting && !others(part)) continue;
      let piece = cutting ? part.replace(/^(?:\w+ly )?(?:\w+ing|looks?|talks?)(?: (?:at|to|with|for|over))? (?=(?:an?|the|another) )/i, '') : part; // whoever was watching him has gone
      cutting = false;
      // "Watching a man make coffee" and "beside a man": from there on, it's him.
      if (him(part)) {
        const at = [...part.matchAll(new RegExp(`\\s(?:\\w+ing(?: (?:at|to|with|for))?|watch\\w*|looks? at|talks? to|with|beside|next to|at|near|behind|from|towards?|to|and|in front of)\\s+(?:an?|the|another)\\s+(?:[\\w-]+\\s+){0,4}?(?:${MAN.boy}|${MAN.girl}|${MAN.other})\\b`, 'gi'))].find((found) => him(part.slice(found.index)) && !others(part.slice(found.index)));
        if (!at) continue;
        piece = part.slice(0, at.index); 
        cutting = true;
      }
      kept += (kept && i ? parts[i - 1] : '') + piece;
    }
    kept = kept.trim().replace(/^(?:while|whereas|as|and|with|but|where)\s+/i, '').replace(/[,\s]+$/, '');
    return kept.split(/\s+/).length > 2 ? `${kept[0].toUpperCase()}${kept.slice(1)}.` : '';
  }).filter(Boolean).join(' ');
  const countPeople = () => {
    draft.tags = draft.tags.filter((tag) => !/^(?:\d\+?(?:girl|boy|other)s?|multiple (?:girls|boys|others)|solo)$/.test(tag));
    const kinds = ['girl', 'boy', 'other'].map((kind) => [kind, draft.people.filter((person) => person.tags.includes(kind)).length]).filter(([, count]) => count);
    draft.tags.unshift(...kinds.map(([kind, count]) => `${count}${kind}${count > 1 ? 's' : ''}`), ...(draft.people.length === 1 && !(draft.contact && draft.view === 'pov') ? ['solo'] : []));
  };
  // The sentence without whoever is out, from the whole one. Words he has changed by hand are only cut, never written over.
  const resayPeople = (change) => {
    const before = draft.fullSummary;
    const untouched = [before, ...['pov', 'out', 'with'].map((view) => summaryFor(view, before))].includes(summaryBox.value);
    change();
    draft.fullSummary = draft.gone.reduce((text, item) => cutFrom(text, item.about), draft.wholeSummary);
    if (untouched) summaryBox.value = draft.view === 'in' ? draft.fullSummary : summaryFor(draft.view, draft.fullSummary);
    return untouched;
  };
  // The shot that's showing, worked out again. One he has typed himself stays.
  const sameShot = (typed) => {
    if (framing() === 'off' || typed || !shotsFor(draft.view).length || framing() !== 'scene') return;
    draft.shotAt -= 1;
    nextShot();
  };
  // Taking someone out by hand lasts for the passage, so Draft again doesn't bring them straight back.
  let outByHand = { text: '', names: new Set() };
  const handOut = () => (chosen && outByHand.text === chosen.text ? outByHand.names : new Set());
  const keepOutOfIt = (name, out) => {
    if (!chosen) return;
    outByHand = { text: chosen.text, names: new Set(handOut()) };
    outByHand.names[out ? 'add' : 'delete'](name);
  };
  const notInPicture = () => {
    const names = [...handOut()];
    return names.length ? [`Leave these people out of the picture altogether, as if the camera can't see them: ${names.join(', ')}. Don't count them in the people tags, don't write a Character line for them, and don't mention them or what they're using in the Tags, Details, Summary or Shot lines.`] : [];
  };
  const leaveOut = (person) => {
    const company = [...draft.people.filter((other) => other !== person), ...(draft.view === 'with' && draft.me && !draft.people.includes(draft.me) ? [draft.me] : [])];
    if (!company.some((other) => !other.shadow)) return;
    const about = wordsAbout(person, company);
    const typed = shotBox.value !== draft.shotText;
    const theirs = person.tags.join(', ').toLowerCase();
    const has = (tags, tag) => new RegExp(`\\b${asPattern(tag)}\\b`, 'i').test(tags);
    draft.wholeSummary = draft.wholeSummary || draft.fullSummary;
    draft.gone = draft.gone || [];
    const start = [draft, ...draft.people].map((group) => [group, group.tags]);
    const item = { person, about, at: draft.people.indexOf(person), tags: [], faint: [], shots: [] };
    draft.people = draft.people.filter((other) => other !== person);
    const whole = resayPeople(() => draft.gone.push(item));
    if (!whole) summaryBox.value = cutFrom(summaryBox.value, about);
    // What only they were using goes with them. The room stays.
    const left = `${draft.people.flatMap((other) => other.tags).join(', ')}, ${summaryBox.value}`;
    const only = (tag) => person.tags.includes(tag) && !draft.people.some((other) => other.tags.includes(tag)) && !(draft.spot || []).includes(tag);
    item.tags = draft.tags.filter((tag) => !PEOPLE.test(tag) && (about.him(tag) || only(tag) || (!(draft.spot || []).includes(tag) && (PROP.test(tag) || /^(?:desk|monitor|keyboard|stove)$/.test(tag)) && has(theirs, tag) && !has(left, tag))));
    item.faint = draft.faint.filter((tag) => item.tags.includes(tag));
    draft.tags = draft.tags.filter((tag) => !item.tags.includes(tag));
    const alone = !company.some((other) => kindIn(other) === kindIn(person));
    const ofThem = (shot, tag) => about.him(tag) || (alone && !shot.both && !shot.pov && new RegExp(`^(?:${kindIn(person) === 'girl' ? 'she is|her' : 'he is|him'}) (?:at|in|on|by|\\w+ing|focused)\\b`, 'i').test(tag)) || item.tags.some((own) => PROP.test(own) && tag === own);
    for (const shot of draft.shots) {
      const gone = shot.tags.filter((tag) => ofThem(shot, tag));
      if (gone.length && gone.length < shot.tags.length) { item.shots.push([shot, shot.tags]); shot.tags = shot.tags.filter((tag) => !gone.includes(tag)); }
    }
    countPeople();
    sameShot(typed);
    item.start = start.map(([group, tags]) => [group, tags, group.tags.join()]);
  };
  const putPersonBack = (item) => {
    const typed = shotBox.value !== draft.shotText;
    const last = draft.people.findIndex((person) => person.shadow);
    draft.people.splice(Math.min(item.at, last < 0 ? draft.people.length : last), 0, item.person);
    const whole = resayPeople(() => { draft.gone = draft.gone.filter((other) => other !== item); });
    if (!whole) summaryBox.value = `${summaryBox.value.trim()} ${{ boy: 'A man', girl: 'A woman' }[kindIn(item.person)] || 'Somebody else'} is there too.`.trim();
    for (const tag of item.tags) addTag(draft, tag);
    // Anything not touched since goes back exactly as it was.
    for (const [group, tags, after] of item.start) if (group !== draft && group.tags.join() === after) group.tags = tags;
    for (const [shot, tags] of item.shots) shot.tags = tags;
    countPeople();
    sameShot(typed);
  };
  const showWho = () => {
    const chip = (text, label, css, action) => {
      const el = make('button', `${BUTTON}padding:8px 12px;${css}`, text);
      el.setAttribute('aria-label', label);
      on(el, 'click', () => { action(); showDraft(); });
      return el;
    };
    const dashed = `border:1px dashed ${BUTTON_COLOUR};background:none;color:${BUTTON_COLOUR};`;
    const others = draft.people.filter((person) => !person.shadow);
    const gone = draft.gone || [];
    const mine = draft.view !== 'in' && draft.me;
    const canLeave = others.length > 1;
    whoRow.replaceChildren('In the picture:',
      ...others.map((person) => (canLeave ? chip(`${person.name} ×`, `Take ${person.name} out`, DARK, () => { leaveOut(person); keepOutOfIt(person.name, true); }) : make('span', 'padding:8px 4px;font-weight:600;', person.name))),
      ...(mine && draft.view === 'with' ? [chip(`${draft.me.name} ×`, `Take ${draft.me.name} out`, DARK, () => switchView('out'))] : []),
      ...gone.map((item) => chip(`${item.person.name} +`, `Put ${item.person.name} back`, dashed, () => { putPersonBack(item); keepOutOfIt(item.person.name, false); })),
      // Left out before the draft was written, so there's nothing to put back until it's drafted again.
      ...[...handOut()].filter((name) => !gone.some((item) => item.person.name === name) && !draft.people.some((person) => person.name === name)).map((name) => chip(`${name} +`, `Put ${name} back`, dashed, () => { keepOutOfIt(name, false); say(`${name} can be in it again. Tap Draft again.`); })),
      ...(mine && draft.view !== 'with' ? [chip(`${draft.me.name} +`, `Put ${draft.me.name} in`, dashed, () => switchView('with'))] : []));
  };
  // Greyed out until there's a draft, so a stray tap can't send the raw story.
  const readySend = (busy = false) => {
    sendButton.disabled = busy || !draft;
    sendButton.style.opacity = sendButton.disabled ? '.4' : '1';
    storyButton.disabled = busy;
  };
  const showDraft = () => {
    show(draftBox, draft ? 'flex' : 'none');
    draftButton.textContent = draft ? 'Draft again' : 'Draft prompt';
    draftButton.style.cssText = `${BUTTON}width:100%;${draft ? DARK : ''}`;
    readySend();
    show(storyButton, draft ? 'none' : '');
    copyButton.textContent = draft ? 'Copy prompt' : 'Copy story text';
    if (draft) {
      for (const { el, view, corners } of viewButtons) {
        const active = view === (draft.view === 'in' ? 'out' : draft.view);
        el.style.cssText = `${BUTTON}flex:1;border-radius:${corners};${active ? '' : DARK}`;
        el.setAttribute('aria-pressed', String(active));
      }
    }
    if (draft) { showWho(); groups.replaceChildren(...[draft, ...draft.people].flatMap(showGroup)); }
    showSize();
  };
  const addTag = (group, tag) => { if (tag && !group.tags.includes(tag)) group.tags.push(tag); };
  // ---- Camera ----
  // One pick from each list, never the same as last time.
  const SHOTS = {
    frame: ['upper body', 'upper body', 'upper body', 'cowboy shot', 'cowboy shot', 'portrait', 'portrait', 'close-up', 'wide shot'],
    angle: ['', 'from side', 'from above', 'from below', 'dutch angle', 'three quarter view', 'from behind, looking back', 'straight-on'],
    look: ['depth of field, blurry background', 'blurry foreground, depth of field', 'backlighting', 'sidelighting', 'foreshortening', 'negative space', 'high contrast', 'bokeh'],
  };
  const FRAMING = /^(?:(?:very )?wide shot|full body|cowboy shot|upper body|lower body|portrait|close-up|straight-on|dutch angle|three quarter view|profile|perspective|foreshortening|fisheye|from (?:above|below|side|behind|outside)|depth of field|blurry (?:back|fore)ground|bokeh)$/;
  const FRAMING_WORDS = /\b(?:shot|angle|close-?up|framing|camera|perspective)\b|\bview$|\bblurr(?:y|ed)\b/;
  const framing = () => frameMode.value;
  let lastFraming = '';
  const shotsFor = (view) => {
    const both = view === 'with' ? draft.shots.filter((shot) => shot.both) : [];
    return both.length ? both : draft.shots.filter((shot) => !shot.both && shot.pov === (view === 'pov'));
  };
  // ---- Framing a touch ----
  // Hands on somebody have to reach what they're touching. Ask for hands on a foot in a picture of a face, and NovelAI
  // draws a spare foot next to the face. So the shot is set by the part being touched: 1 head, 2 body and arms, 3 thigh or knee, 4 lower leg or foot.
  const TOUCHED = [
    [4, 'foot|feet|toes?|soles?|ankles?|shins?|cal(?:f|ves)|shoes?|boots?|socks?|shoelaces?|laces'],
    [3, 'knees?|thighs?|legs?'],
    [1, 'face|cheeks?|chin|jaw|lips|mouth|nose|forehead|temples?|ears?|hair|head|eyes?|glasses|neck'],
    [2, 'hands?|fingers?|wrists?|arms?|elbows?|shoulders?|back|waist|hips?|sides?|stomach|belly|chest|collar|ribs'],
  ];
  const ANY_PART = TOUCHED.map(([, words]) => words).join('|');
  const TOUCHING = '(?:massag|rub|hold|held|touch|strok|caress|squeez|bandag|wrap|tend|lift|grip|grab|cradl|cup|tickl|kiss|brush|comb|wash|dry|lac|unlac|ty(?:ing|es)|untying|examin|check|clean|stitch|splint|pull|press|pat|tak|tug|zip|unzip|unbuckl|support|knead|treat|dress)\\w*';
  const OF_WHOM = "(?:(?:her|his|their)|(?:the |a )?(?:\\w+ )?(?:woman|man|girl|boy|person|viewer|another|other)['’]s)";
  const TOUCHED_IN = [
    `\\bhands? (?:\\w+ ){0,3}?(?:on|around|over|under|against) (${OF_WHOM}) (?:[\\w-]+ ){0,2}?(${ANY_PART})\\b`,
    `\\b${TOUCHING} (?:\\w+ ){0,2}?(${OF_WHOM}) (?:[\\w-]+ ){0,2}?(${ANY_PART})\\b`,
    `\\b(${OF_WHOM}) (?:[\\w-]+ ){0,2}?(${ANY_PART}) (?:[\\w'’]+ ){0,4}?(?:in|${TOUCHING}) `,
  ].map((text) => new RegExp(text, 'gi'));
  const TOUCHED_TAG = new RegExp(`^(?:(${ANY_PART}) (?:massage|rub)|hands? on (?:another's |her |his )?(${ANY_PART})|(?:holding|grabbing|touching|massaging|rubbing) (?:another's |her |his )(${ANY_PART}))$`);
  const zoneOf = (word) => (TOUCHED.find(([, words]) => new RegExp(`^(?:${words})$`, 'i').test(word)) || [0])[0];
  // Part of somebody resting on somebody, with no hands in it: feet in a lap, a head on a shoulder.
  const RESTS = new RegExp(`\\b(${OF_WHOM}) (?:(?!hands? )[\\w-]+ ){0,2}?(${ANY_PART}) (?:(?!(?:and|while|as|with|hands?) )[\\w'’]+ ){0,4}?(in|on|across|over|against|into|onto) (${OF_WHOM}) (?:\\w+ )?(lap|knees?|thighs?|legs?|chest|shoulders?|arms?|back|stomach)\\b`, 'gi');
  const REST_TAG = /^(feet|foot|legs?|head) (on|in|across) (?:another's |person's |his |her )?(lap|shoulder|chest)$/;
  const LAP = /^(?:lap|knees?|thighs?|legs?)$/i;
  const ofViewer = (whose) => /viewer/i.test(whose);
  // Who is touching what, as far as this view goes: the viewer and somebody, or one person drawn and another.
  // The sentence has the last word, then what the draft said is happening now. Tags gather up everything that went on
  // in the passage, so they only count when neither of those says, and the player is down as doing it.
  const touchIn = (view) => {
    const drawn = draft.people.filter((person) => !person.shadow && !isMe(person.name));
    const has = (kind) => drawn.some((person) => person.tags.includes(kind));
    const lines = (text) => (text || '').split(/(?<=[.!?])\s+/).filter((line) => text === draft.fullSummary || !UNTOUCHED.test(line));
    const mixed = (line) => /\b(?:man|boy|he|his|him)\b/i.test(line) && /\b(?:woman|girl|she|her)\b/i.test(line);
    // "His head in his hands" is his own head.
    const theirs = (whose) => ofViewer(whose) || view === 'with' || !/^(?:her|his)$/i.test(whose) || has(/^her$/i.test(whose) ? 'girl' : 'boy');
    const most = (found) => found.sort((a, b) => b.zone - a.zone)[0]; // the part farthest from the face is the one a close shot loses
    const handsIn = (text, test) => most(lines(text).filter(test).flatMap((line) => TOUCHED_IN.flatMap((look) => [...line.matchAll(look)].flatMap(([all, whose, part]) => {
      // "In the viewer's hands" says whose hands they are, not what they're on.
      if (!theirs(whose) || (ofViewer(whose) && /^(?:hands?|fingers?|arms?)$/i.test(part)) || (/\bhands?$/i.test(all) && /\bin (?:her|his|their) hands?$/i.test(all))) return [];
      return [{ hands: true, zone: ofViewer(whose) ? 2 : zoneOf(part), part: part.toLowerCase(), whose: ofViewer(whose) ? '' : whose.toLowerCase() }];
    }))));
    const restIn = (text, viewer) => most(lines(text).flatMap((line) => [...line.matchAll(RESTS)].flatMap(([, whose, part, how, other, where]) => {
      if (ofViewer(whose) || !theirs(whose) || ofViewer(other) !== viewer || (!viewer && whose.toLowerCase() === other.toLowerCase())) return [];
      return [{ rest: true, zone: zoneOf(part) === 3 && LAP.test(where) ? 4 : zoneOf(part), part: part.toLowerCase(), whose: whose.toLowerCase(), how: how.toLowerCase(), where: where.toLowerCase() }];
    })));
    const tags = [...draft.tags, ...drawn.flatMap((person) => person.tags), ...(draft.touch || []).flatMap(([, gone]) => gone)];
    const tagged = tags.map((tag) => tag.match(TOUCHED_TAG)).filter(Boolean).map((match) => match[1] || match[2] || match[3]).map((part) => ({ hands: true, zone: zoneOf(part), part, whose: '' }));
    const byViewer = (line) => HANDS_ON.test(line) || (view === 'with' && VIEWER.test(line));
    const said = HANDS_ON.test(draft.fullSummary);
    const deeds = [draft.me, ...draft.people.filter((person) => isMe(person.name))].filter(Boolean).flatMap((person) => person.tags);
    const didIt = (touch) => deeds.some((deed) => new RegExp(`^(?:hands? on|${TOUCHING}) (?:[\\w'’]+ ){0,3}?(?:${TOUCHED.find(([zone]) => zone === touch.zone)[1]})$`, 'i').test(deed) || (deed.match(TOUCHED_TAG) || []).slice(1).some((part) => part && zoneOf(part) === touch.zone));
    const resting = tags.map((tag) => tag.match(REST_TAG)).filter(Boolean).map(([, part, how, where]) => ({ rest: true, zone: LAP.test(where) && zoneOf(part) > 2 ? 4 : zoneOf(part), part, whose: '', how: part === 'head' ? how : 'in', where }));
    const unsaid = (touch) => touch && { ...touch, unsaid: true };
    const found = handsIn(draft.fullSummary, byViewer) || unsaid(handsIn(draft.settled, (line) => HANDS_ON.test(line))) || restIn(draft.fullSummary, true) || unsaid(restIn(draft.settled, true))
      || (said ? most(tagged) || { hands: true, zone: 2, part: '', whose: '' } : unsaid(most(tagged.filter(didIt))) || unsaid(most(resting.filter(() => view === 'pov' && drawn.length === 1))));
    if (found) return { ...found, viewer: true };
    if (view === 'pov' || drawn.length + (view === 'with' ? 1 : 0) < 2) return null;
    return handsIn(draft.fullSummary, mixed) || restIn(draft.fullSummary, false) || most(tagged) || null;
  };
  const DISTANCE = /^(?:(?:very |extreme )?(?:wide|long|medium|cowboy) shot|full body|upper body|lower body|portrait|head and shoulders|(?:extreme )?close-?up(?: shot)?)$/;
  const ANGLE = /^(?:from (?:above|below|side|behind|outside|front)|straight-on|dutch angle|three quarter view|profile)$/;
  const TIGHT = /\b(?:close-?up|portrait|head and shoulders)\b/;
  const atTouch = (tags, touch, view, used) => {
    // Without him in it there's nothing to make room for.
    if (!touch || (view === 'out' && touch.viewer)) return tags;
    const sole = draft.people.length === 1 ? draft.people[0] : null;
    const whose = (!sole && touch.whose) || (sole ? { girl: 'her', boy: 'his' }[['girl', 'boy'].find((kind) => sole.tags.includes(kind))] || 'their' : 'the');
    const held = touch.rest ? `${whose} ${touch.part} ${touch.how} the viewer's ${touch.where}` : `${whose} ${touch.part} in the viewer's hands`;
    // Where the sentence doesn't mention it, the shot does, so the two agree.
    const before = tags;
    if (view === 'pov' && touch.unsaid && touch.part && touch.zone < 4) tags = [...tags, held];
    // A head in his lap is looked down at.
    if (view === 'pov' && touch.rest && touch.zone === 1 && LAP.test(touch.where)) return [...tags.filter((tag) => DISTANCE.test(tag)).slice(0, 1), 'from above', ...tags.filter((tag) => !DISTANCE.test(tag) && !ANGLE.test(tag))];
    if (touch.zone < 2) return tags;
    const words = (TOUCHED.find(([zone]) => zone === touch.zone) || [])[1];
    const shows = (tag) => (!!touch.part && new RegExp(`\\b(?:${words})\\b`, 'i').test(tag)) || /\b(?:viewer|his|her|their|pov) ?(?:['’]s )?hands?\b/.test(tag);
    const text = tags.join(', ');
    const named = before.some(shows);
    const list = loadTagList();
    const swap = (to, off = () => false) => [...to, ...tags.filter((tag) => !DISTANCE.test(tag) && !TIGHT.test(tag) && !to.includes(tag) && !off(tag))];
    const child = draft.people.some((person) => ageOf(person) && ageOf(person) < 18);
    // "On her eyes" would pull a wider shot straight back in.
    const upClose = (tag) => !list.exact(tag) && !isFace(tag) && !GAZE.test(tag) && /\b(?:eyes?|rim|lips)\b/.test(tag);
    if (touch.zone === 2) return TIGHT.test(text) && !named ? swap(['upper body'], upClose) : tags;
    if (touch.zone === 3) return (TIGHT.test(text) || /\bupper body\b/.test(text)) && !(TIGHT.test(text) && named) ? swap(['cowboy shot'], upClose) : tags;
    if (view !== 'pov' || child) return (TIGHT.test(text) && !named) || /\b(?:upper body|cowboy shot)\b/.test(text) ? swap(view === 'pov' ? ['full body'] : ['full body', 'from side'], (tag) => ANGLE.test(tag)) : tags;
    // Through the eyes of whoever is down at their feet: the foot is nearest, and the face is at the far end.
    const their = /^(?:her|his|their)$/.test(whose) ? whose : 'the';
    const pair = /^(?:foot|ankle|calf|shin|shoe|boot|sock)$/.test(touch.part) ? [`${their} other leg beside it`] : [];
    const legs = zoneOf(touch.part) === 3 ? `the rest of ${{ her: 'her', his: 'him' }[their] || 'them'} leading away` : `${their} legs leading away to ${their} face`;
    const ways = {
      whole: ['full body', 'foreshortening', `${held} nearest the viewer`, ...pair, `the rest of ${{ her: 'her', his: 'him' }[their] || 'them'} beyond`, `${their} face farthest away`],
      face: ['foreshortening', `${held} at the bottom of the frame`, ...pair, legs, `${their} face in focus beyond`],
      hands: ['foreshortening', ...(touch.hands ? ['hand focus'] : []), 'depth of field', ...(touch.hands ? [`${held} large in the foreground`, `${their} face small and blurred in the background`] : [`${held} large and slightly blurred in the foreground`, `${their} face in focus behind`])],
    };
    const first = TIGHT.test(text) ? (named ? 'hands' : 'face') : 'whole';
    const way = [first, 'face', 'whole', 'hands'].find((item) => !used.has(item)) || first;
    used.add(way);
    // What the shot said about where things are was written for the old camera position.
    const placed = (tag) => ANGLE.test(tag) || shows(tag) || /\b(?:foreground|perspective|viewpoint)\b/.test(tag) || (!list.exact(tag) && !isFace(tag) && !GAZE.test(tag) && /\b(?:eyes?|face|lips|head|body|legs?|lap|knees?|shoulders?|background|frame|visible|edge|left|right|focus)\b/.test(tag)) || (way === 'hands' && /\bblurry background\b/.test(tag));
    return swap(ways[way], placed);
  };
  // The draft's own shots for this view, strongest first. Another shot steps through them.
  const nextShot = () => {
    draft.hides = [];
    tidyFaces();
    // bare-forced head-and-shoulders shot removed
    const pov = draft.view === 'pov';
    const child = draft.people.some((person) => ageOf(person) && ageOf(person) < 18);
    const suits = (tag, shot) => !(pov && (shot && shot.noFace ? /wide shot|aerial/ : /wide shot|from behind|aerial/).test(tag));
    let shots = framing() === 'scene' ? shotsFor(draft.view) : [];
    if (!shots.length) {
      shotWhy.textContent = '';
      pickShot();
      return;
    }
    // One shot from far back is plenty, as long as there's a closer one.
    const far = shots.filter((shot) => reach(shot.tags.join(', ')) < 0 && shot.tags.some((tag) => /full body|wide shot/.test(tag)));
    if (far.length < shots.length) shots = shots.filter((shot) => !far.slice(1).includes(shot));
    // Each shot carries its own gaze and expression when one person is drawn.
    const touch = touchIn(draft.view);
    const used = new Set();
    draft.near = false;
    const framed = shots.map((shot) => {
      const own = shot.tags.filter((tag) => suits(tag, shot) && !draft.tags.includes(tag) && !shot.hides.includes(tag));
      const tags = atTouch(own, touch, draft.view, used);
      if (tags !== own && tags.includes('foreshortening')) draft.near = true;
      // A shot that has been moved shows things the old one hid.
      return { text: join(tags), hides: tags === own ? shot.hides : [] };
    });
    const texts = framed.map((shot) => shot.text);
    const count = shots.length + (mixBox.checked && shots.length > 1 ? 1 : 0);
    draft.shotAt = draft.shotView === draft.view ? (draft.shotAt + 1) % count : 0;
    draft.shotView = draft.view;
    const at = draft.shotAt - (count - shots.length);
    draft.hides = at < 0 ? framed.map((shot) => shot.hides) : [framed[at].hides];
    shotBox.value = at < 0 ? `||${texts.join('|')}||` : texts[at];
    draft.shotText = shotBox.value;
    shotWhy.textContent = at < 0
      ? `NovelAI picks one of these ${shots.length} for each picture: ${shots.map((shot, i) => shot.why || `shot ${i + 1}`).join('; ')}. Tap Another shot to choose one yourself.`
      : `${shots[at].why ? `Why: ${shots[at].why}. ` : ''}Shot ${at + 1} of ${shots.length}.`;
  };
  let lastShot = {};
  const pickShot = () => {
    const pov = draft.view === 'pov';
    const crowd = draft.people.length > 1;
    const child = draft.people.some((person) => ageOf(person) && ageOf(person) < 18);
    const fits = (item) => !(pov && /wide|full body|behind|from side|dutch|three quarter|negative/.test(item)) && !(crowd && /portrait|behind/.test(item)) && !(child && /below|behind/.test(item));
    const shot = {};
    for (const [kind, all] of Object.entries(SHOTS)) {
      const list = all.filter((item) => fits(item) && item !== lastShot[kind]);
      shot[kind] = list[Math.floor(Math.random() * list.length)];
    }
    lastShot = shot;
    shotBox.value = join(atTouch(splitTags(join([shot.frame, shot.angle, shot.look])), touchIn(draft.view), draft.view, new Set()));
  };

  // ---- Keeping the player's own character out of the picture ----
  const GAZE = /^(?:looking|facing|closed eyes|eyes closed)|looking /;
  const TOGETHER = /^(?:pov hands|couple|hetero|yuri|yaoi|solo|solo focus|male focus|looking at another|eye contact|facing another|height difference|size difference|side-by-side|back-to-back|pov|out of frame|multiple (?:girls|boys|others))$/;
  const isMe = (name) => {
    const me = meBox.value.trim().toLowerCase();
    return !!me && (name.toLowerCase() === me || name.toLowerCase().split(' ')[0] === me.split(' ')[0]);
  };
  const randomView = () => ['pov', 'out'][Math.floor(Math.random() * 2)];
  let lastView = '';
  const pickView = () => {
    if (/^(?:in|pov|out|with)$/.test(meMode.value)) return meMode.value;
    if (!cast.some((person) => isMe(person.name))) return 'in';
    return meMode.value === 'mix' ? randomView() : meMode.value;
  };
  const DIRECTOR = `Direct the picture like a film still. After the Summary line, write Shot lines in this form: Shot KIND: why = framing; face: tags; hides: tags
Why is a few words on what the moment is about. Framing is 5 to 9 parts separated by commas: how close, the camera angle, the direction people face or move, one or two effects of light, focus or movement, and last a short phrase placing the main things in the frame, such as lantern swinging in the foreground on the left. Every part but that phrase must be a real Danbooru tag, such as sidelighting, lens flare, backlighting or shadow, not a description such as harsh light from streetlights. Nobody's name means anything to an image generator, so write her face or the woman's face, never a name.
First decide what this exact moment is about, then choose framing that makes someone feel it:
In a car or other vehicle: seen from the next seat, over the dashboard or through the windscreen, with hands on the wheel, light from the dashboard and the street streaming past the windows.
Fight, or a rush on foot: from below or dutch angle, close to the action, running towards viewer or from behind with what they're after ahead, foreshortening, motion blur, dynamic pose.
A feeling or decision: portrait or close-up, soft or hard sidelighting, blurry background, space on the side they are looking to.
Two people talking or arguing: upper body or cowboy shot, three quarter view, something from the scene large and blurred in the foreground.
Hiding, watching or suspicion: through window, from behind, blurry foreground, shadow, silhouette, half the frame dark.
Power or threat: from below. Someone small, lost or outnumbered: from above, very wide shot, negative space.
A find, a clue or something in the hands: close-up on it with depth of field, the person behind it.
Somewhere new or grand: very wide shot, scenery, vanishing point, people small in it.
Quiet everyday moments: upper body, camera at table height, light from a window or lamp, something they're using in the foreground.
Whatever they are chasing, facing, holding or reacting to must be in the frame, or clearly where they are looking. Avoid the flat default of one person side-on, full length, centred and at eye level. Each Shot line must be a really different picture of the same moment, with the strongest first, and must make sense by itself, because only one gets used. When just one person is drawn, also give each Shot where they are looking, and one small gesture, chosen to suit that angle and true to Now, and leave gaze and expression out of the Character line.
After face: put 1 or 2 expression tags that fit their Mood, worded a little differently in each Shot, whenever any of the face can be seen. If the face can't be seen, because they are seen from behind, turned away, or their head is outside the frame, write face: hidden and no expression or eye tags at all. Keep what they are mainly doing in the Character line. Never vary age, looks or clothes. Always say how close the shot is, such as close-up, portrait, upper body, cowboy shot or wide shot.
Stay close. Give the Shot lines of one kind different distances and different angles, and let at most one of them be a full body or wide shot, only when the size of the place or the whole figure is the point of the moment. For the rest, make the composition interesting: something large and blurred in the foreground, framed by a window, doorway or mirror, a strong angle from below or above, dutch angle, the face off to one side with space where they are looking, deep shadow, or light from behind.
A generator widens or turns the shot to fit in everything it's told about, so finish each Shot line, after face:, with hides: and every clothing or looks tag, and every one of the Details, that this exact shot wouldn't show. Leave the place, the light, the poses and the actions out of hides. Picture the frame and go through them one by one: is it below or outside the edge, on the side turned away, covered by something, or too small to see from there? Anything on a part of the body that is in the frame and facing it is visible, so never list it. Copy those tags word for word, or write hides: none. If something that matters to the moment would be hidden, make one of the Shot lines show it. When someone's hands are on someone, every Shot line has to have the part they're touching in the frame. In a Shot pov, the camera is where the person touching is, so that part is nearest and the rest of the other person leads away behind it: rubbing a foot is seen from the foot end, with the face far off, never in a portrait. Frame people for the story, never to show off their bodies.`;
  const viewRules = (view) => {
    const me = meBox.value.trim() || 'the player';
    const rules = me ? [`A line marked (${me}'s turn) starts ${me}'s part, where "I" is ${me}. In the reply after it, "I" is the other character. In Scene to draw, those replies are marked (Reply).`, `Settle whose each action, pose and expression is before you write any line. In ${me}'s turns, whatever "I" do, hold or feel is ${me}'s, and so is whatever a reply says "he", "you" or ${me} does or feels, when that means ${me}. None of it goes in anyone else's Mood, Character or Shot lines, or in Tags. If ${me} blushes, hides or leans back, the others are seen reacting to that in their own way, doing what the replies say they do.`] : [];
    if (view !== 'in') {
      rules.push(`The story is a roleplay and ${me} is the player's own character. ${me} must not appear in the picture: don't count ${me} in the people tags, don't write a Character line for ${me}, and don't write ${me}'s name anywhere except the Now, Earlier, Unseen and State lines. Straight after the Earlier line, add this line: Unseen: ${me} = everything ${me} is wearing, holding and doing, as tags. In ${me}'s turns, I and my mean ${me}, so my tie there is ${me}'s tie. Nothing on the Unseen line belongs to anyone else: leave it out of everyone's State, Outfit, Tags, Shot and Character lines, unless another person clearly has their own. If the Summary can't make sense without ${me}, say the viewer, never a man, a woman, he or she, such as The viewer is unbuckling her seatbelt. Never put ${me} in a Shot line, and never use an over the shoulder shot, because that would show ${me}. If the text says "I", "me" or "you" about ${me}, that person is not drawn. Everyone else is the focus.`);
      const pov = `The picture is what ${me} sees, so others look or react towards the viewer.`;
      const camera = `${me} is out of frame, so others may look or react towards someone outside the picture.`;
      const together = `In a Shot together, and nowhere else, ${me} is in the picture too, so there you may place ${me} and use a shot from over ${me}'s shoulder. Both of them must be in the frame, with what passes between them in the middle of it. Never show ${me}'s face: ${me} is seen from behind, turned away, in the near foreground, or with their head cut off by the edge of the frame. The other person's face is the one to show, and face: is only about them.`;
      if (view === 'with') rules.push(together);
      else if (view === 'auto') {
        rules.push(`Decide how the moment is best seen, and add one more line just before the Character lines: View: pov, View: camera or View: together. Ask what somebody would need to see to understand the moment. Use pov when ${me}'s own eyes show it best: someone is facing ${me} and talking to them, looking at them, reaching for them or handing them something. ${pov} Use together when the moment is between ${me} and someone else, and ${me}'s own eyes would show it badly because it takes both bodies to make sense of it: a hug, a dance, leaning on or holding on to each other, walking arm in arm, carrying, helping someone up, side by side at the same task, a struggle. ${together} Use camera when someone is busy with something else, turned away, moving about or across the room, or when the place or the action matters most. ${camera}${lastView ? ` The last picture was ${{ pov: 'pov', with: 'together' }[lastView] || 'camera'}. Only if two would suit equally well, pick one that's different.` : ''}`);
      } else rules.push(view === 'pov' ? pov : camera);
    }
    if (cast.some((person) => person.on && person.set && (person.set.outfits || []).length)) rules.push('Some people have a Set outfit. When what they are wearing in the story is that outfit, even if the story only mentions part of it or words it differently, copy every tag of the Set outfit onto their Outfit line, then add or take off only what the story says is different. When they are dressed for something else, leave the Set outfit out.');
    if (myWords().length) rules.push(`Never use any of these, in any line: ${myWords().join(', ')}.`);
    if (framing() !== 'off') rules.push('Leave camera angle and framing tags out of the Tags, Summary and Character lines, because they are chosen separately.');
    if (framing() === 'scene') {
      const kinds = view === 'in' ? 'three lines, all Shot camera' : view === 'auto' ? 'five lines: three of the kind you pick on the View line, and one of each other kind out of Shot pov, Shot camera and Shot together' : view === 'with' ? 'four lines, three Shot together and one Shot camera' : view === 'pov' ? 'four lines, three Shot pov and one Shot camera' : 'four lines, three Shot camera and one Shot pov';
      rules.push(`${DIRECTOR}\nWrite ${kinds}.${view === 'in' ? '' : ' In Shot pov, the camera is the player\'s own eyes, so people are near enough to deal with and never seen in a very wide shot.'}${lastFraming ? ` The last picture was framed: ${lastFraming}. Choose something different unless this moment truly calls for the same.` : ''}`);
    }
    return rules;
  };
  // The model is asked to leave the player out, and this makes sure of it.
  const FACE = /\b(?:smil\w*|smirk\w*|grin\w*|laugh\w*|eyebrows?|parted lips|open mouth|clenched teeth|gritted teeth|blush|surprised|wide-eyed|worried|nervous|sad|tears|sleepy|bored|embarrassed|determined|pout\w*|expressionless|tired|scared|shouting|relieved|amused|excited|happy|crying|flustered|confused|grimace|wince|sigh|smug|exhausted|proud|curious|concerned|panicking|teeth|biting own lip|raised eyebrow|afraid|fear|shocked|frustrated|disgust)\b/;
  // What the shots settle for themselves would argue with the character's own tags.
  const tidyFaces = () => {
    const shots = shotsFor(draft.view);
    if (framing() !== 'scene' || !shots.length) return;
    if (shots.every((shot) => shot.noFace)) for (const person of draft.people) person.tags = person.tags.filter((tag) => (!isFace(tag) || fixedLook(person, tag)) && tag !== 'looking at viewer');
    if (draft.people.length !== 1) return;
    for (const test of [(tag) => GAZE.test(tag), isFace]) {
      if (shots.every((shot) => shot.noFace || shot.tags.some(test))) draft.people[0].tags = draft.people[0].tags.filter((tag) => !test(tag) || fixedLook(draft.people[0], tag));
    }
  };
  // With both of them in the picture there's no viewer, so the player is a man or a woman in it.
  const myWord = () => {
    const me = castMember(meBox.value.trim());
    const age = me ? ageOf(me) : 0;
    return { boy: age && age < 18 ? 'boy' : 'man', girl: age && age < 18 ? 'girl' : 'woman' }[me && me.set && me.set.kind] || 'person';
  };
  const summaryFor = (view, text) => (view === 'pov' ? text : view === 'with' ? text.replace(/\b(the) viewer\b/gi, (all, the) => `${the} ${myWord()}`).replace(/\bthe (man|woman)\b[^.!?]*/gi, (part, who) => part.slice(0, 7).concat(part.slice(7).replace(new RegExp(`\\bthe ${who}['’]s\\b`, 'gi'), who.toLowerCase() === 'man' ? 'his' : 'her'))) : withoutViewer(text));
  const HANDS_ON = /\bviewer(?:['’]s (?:hands?|fingers|arms?)\b|[^.]*\b(?:unbuckl|hold|touch|reach|grab|hand(?:s|ing) |pull|push|carr|catch|lift|help|wip|bandag|strok|massag|rub(?:s|bing)|squeez|pat(?:s|ting)|offer|pass(?:es|ing) |pour|open))|\b(?:massaged|rubbed|held|touched|carried|lifted|helped|stroked|bandaged|tended|squeezed|handed|fed)\b[^.,;]*\bby the viewer\b/i;
  const FACING = /^(?:face-to-face|facing each other)$/;
  // ---- Two people touching are both in the picture ----
  const WHOSE = "(?:another|other|person)(?:['’]s)?";
  const TOUCH_TAG = new RegExp(`^(?:(?:mutual |group |imminent )?hug(?: from behind)?|(?:incoming )?kiss|(?:cheek|forehead|hand|neck|french|imminent) kiss|kissing(?: \\w+)?|holding hands|interlocked fingers|cuddling|spooning|snuggling|embrac(?:e|ing)|arms? (?:around|over) (?:\\w+['’]s )?(?:neck|waist|shoulders?|back)|arms? around ${WHOSE}|locked arms|arm in arm|carrying person|princess carry|piggyback|shoulder carry|sitting on (?:lap|person)|lap pillow|dancing together|slow dancing|headlock|wrestling|head on ${WHOSE} (?:shoulder|chest|lap)|heads together|leaning on person|hands? on ${WHOSE} [\\w ]+|(?:holding|grabbing|touching) ${WHOSE} [\\w ]+)$`);
  const TOUCHES = /\b(?:hug(?:s|ged|ging)?|embrac(?:e|es|ed|ing)|cuddl\w*|snuggl\w*|kiss(?:es|ed|ing)?|hold(?:s|ing)? hands|hand in hand|arm in arm|arms? (?:\w+ )?(?:a?round|over|about) (?!(?:her|his|their) own\b)(?:[\w'’]+ )?(?:neck|waist|shoulders?|back|him|her|them|viewer)|danc(?:es|ing) (?:together|with)|lean(?:s|ing) (?:on|against|into) (?:him|her|them|the viewer|the man|the woman)|(?:carr(?:ies|ying)|wrestl(?:es|ing)|tackl(?:es|ing)|grappl(?:es|ing)) (?:with )?(?:him|her|them|the viewer|the man|the woman|a man|a woman))\b/i;
  const UNTOUCHED = /\b(?:about to|after|before|almost|nearly|earlier|wants? to|hop(?:es|ing) to|let(?:s|ting)? go|no longer|(?:step|pull|draw|mov)\w* (?:back|away)|dream\w*|remember\w*|imagin\w*|thinking|photo\w*|picture of|hug(?:s|ging) (?:her|his|their) (?:own )?(?:knees|legs|chest|pillow|coat|bag|arms))\b/i;
  // Where the arms go is the story's to say. "Arm hug" is hugging somebody's arm, and the draft writes it for any hug.
  const HOLD = /^(?:arm hug|waist hug|head hug|hug from behind|arms? around (?:neck|waist|shoulders?|back))$/;
  const holdInStory = (scene, names) => {
    const plain = (words) => words.replace(/[^\p{L}]+/gu, ' ').trim().toLowerCase();
    const drawn = plain(scene);
    const found = { hugs: false, tags: [], his: false };
    // The story's own lines say whose turn it is. The scene being drawn doesn't.
    for (const line of storyNow().split('\n')) {
      const his = /^\s*~/.test(line);
      for (const said of line.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ').split(/(?<=[.!?;])\s+/)) {
        const at = said.search(/\b(?:hug(?:s|ged|ging)?|embrac(?:e|es|ed|ing)|(?:arms?|hands) (?:\w+ )?a?round|cl(?:ung|ings?|inging) to (?:his|her|my) arm)\b/i);
        if (at < 0 || !drawn.includes(plain(said)) || NOT_YET.test(said.slice(Math.max(0, at - 40), at)) || /\b(?:had(?:n['’]t)? (?:\w+ ){0,2}hugged|(?:never|not) (?:\w+ )?hugged|a hug|own (?:knees|legs|arms|waist)|pillow|cushion)\b/i.test(said) || names.some((name) => new RegExp(`\\b${asPattern(name)}\\b`, 'i').test(said))) continue;
        const [, arm, part] = said.match(/\b(arms?|hands) (?:\w+ )?a?round (?:\w+(?:['’]s)? )?(neck|waist|shoulders?|back)\b/i) || [];
        const tags = [...(part ? [`${/^arm$/i.test(arm) ? 'arm' : 'arms'} around ${part.toLowerCase().replace(/s$/, '')}`] : []), ...(/\bfrom behind\b/i.test(said) ? ['hug from behind'] : []), ...(/\b(?:hug\w*|cl(?:ung|ings?|inging) to|(?:arms|hands) (?:\w+ )?a?round) (?:his|her|my|\w+['’]s) (?:\w+ )?arm\b/i.test(said) ? ['arm hug'] : [])];
        found.hugs = true;
        if (tags.length) { found.tags = tags; found.his = his !== /\b(?:his|her|he|she) (?:\w+ )?(?:arms?|hands|hug\w*|wrap\w*|put\w*)\b/i.test(said.slice(0, at + 4)); }
      }
    }
    return found;
  };
  const rightHold = (answer, text, list) => {
    const others = answer.people.filter((person) => !isMe(person.name));
    if (others.length !== 1) return;
    const first = (name) => name.split(' ')[0];
    const { hugs, tags, his } = holdInStory(text, cast.map((person) => person.name).filter((name) => !isMe(name) && first(name) !== first(others[0].name)).map(first));
    if (!hugs) return;
    const own = tags.map((tag) => list.exact(tag) || list.exact(tag.replace(/^arms/, 'arm')) || tag);
    const wrong = (tag) => { const name = list.exact(tag) || tag; return HOLD.test(name) && !own.includes(name) && !own.includes(name.replace(/^arm /, 'arms ')); };
    let swapped = false;
    for (const group of [answer, ...others, ...answer.shots]) {
      const kept = group.tags.filter((tag) => !wrong(tag));
      swapped = swapped || kept.length < group.tags.length;
      group.tags = kept;
    }
    answer.unseen = answer.unseen.filter((tag) => !wrong(tag));
    const all = () => [answer, ...others].flatMap((group) => group.tags).map((tag) => list.exact(tag) || tag);
    if (own.length && !his) {
      others[0].tags = [...others[0].tags.filter((tag) => !/^arms? at (?:own )?sides?$/.test(tag)), ...own.filter((tag) => !all().includes(tag))];
    } else if (own.length) answer.unseen = [...own, ...answer.unseen.filter((tag) => !own.includes(tag) && !/^arms? at (?:own )?sides?$/.test(tag))];
    if ((swapped || own.length) && !all().includes('hug')) answer.tags.push('hug');
    // Mid-hug, nobody has stepped back yet.
    answer.summary = answer.summary.replace(/\b(?:steps|pulls|draws|moves) (?:back|away) and (?=\w+s\b)/gi, '').split(/(?<=[.!?])\s+/).filter((line) => !/^(?:\w+ ){1,3}(?:steps|pulls|draws|moves) (?:back|away)[.!]$|^(?:\w+ ){1,3}lets go[.!]$/i.test(line)).join(' ');
  };
  const touching = (answer) => {
    const me = meBox.value.trim();
    const other = answer.people.filter((person) => !isMe(person.name));
    if (!castMember(me) || !other.length) return false;
    const first = (name) => new RegExp(`\\b${asPattern(name.split(' ')[0])}\\b`, 'i');
    const named = (line) => first(me).test(line) || /\bviewer\b/i.test(line);
    const lines = `${answer.now} ${answer.summary}`.split(/(?<=[.!?])\s+/).filter((line) => TOUCHES.test(line) && !UNTOUCHED.test(line));
    if (lines.some(named)) return true;
    // With nobody else drawn, whoever she has her arms round is the player, unless the story's line names somebody else.
    if (other.length > 1 || cast.some((person) => !isMe(person.name) && !first(person.name).test(other[0].name) && lines.some((line) => first(person.name).test(line)))) return false;
    const unsaid = !UNTOUCHED.test(`${answer.now} ${answer.summary}`);
    return !!lines.length || (unsaid && [...answer.tags, ...other[0].tags].some((tag) => TOUCH_TAG.test(tag)));
  };
  const applyView = (view, again) => {
    const drop = (group, test) => {
      group.tags = group.tags.filter((tag) => !test(tag));
      group.left = group.left.filter((tag) => !test(tag));
    };
    const isLoose = (group, tag) => group.loose.some((item) => item.tag === tag);
    draft.view = view;
    lastView = view;
    for (const person of draft.people) {
      person.tags = person.tags.filter((tag) => tag !== person.gaze);
      person.gaze = '';
    }
    if (framing() !== 'off' && !again) for (const group of [draft, ...draft.people]) drop(group, (tag) => FRAMING.test(tag) || (isLoose(group, tag) && FRAMING_WORDS.test(tag)));
    if (view === 'in') return;
    if (VIEWER.test(draft.fullSummary)) {
      // Kept whole, so flipping between the two views brings it back.
      if (['pov', 'out', 'with'].some((item) => summaryBox.value === summaryFor(item, draft.fullSummary))) summaryBox.value = summaryFor(view, draft.fullSummary);
    }
    draft.people = draft.people.filter((person) => !person.shadow);
    // Nobody hugs the air. The hug comes back if the picture is switched to one that has room for it.
    for (const [group, tags] of draft.touch || []) group.tags.push(...tags.filter((tag) => !group.tags.includes(tag)));
    draft.touch = [];
    if (draft.contact && view === 'out') for (const group of [draft, ...draft.people]) {
      draft.touch.push([group, group.tags.filter((tag) => TOUCH_TAG.test(tag))]);
      group.tags = group.tags.filter((tag) => !TOUCH_TAG.test(tag));
    }
    const mine = draft.people.filter((person) => isMe(person.name));
    // What the tags say about a touch has to match it. Hands that have moved on go, and without him in it, so does whatever he was part of.
    const touch = draft.contact && view === 'out' ? null : touchIn(view);
    if (touch && touch.viewer && touch.part && view !== 'with') for (const group of [draft, ...draft.people]) {
      const gone = group.tags.filter((tag) => {
        const hand = tag.match(TOUCHED_TAG);
        if (hand) return (view === 'out' || touch.rest) && zoneOf(hand[1] || hand[2] || hand[3]) === touch.zone;
        return view === 'out' && REST_TAG.test(tag);
      });
      draft.touch.push([group, gone]);
      group.tags = group.tags.filter((tag) => !gone.includes(tag));
    }
    draft.people = draft.people.filter((person) => !isMe(person.name));
    if (!draft.people.length) {
      // Nobody else is there, so it's a picture of the place.
      drop(draft, (tag) => PEOPLE.test(tag) || TOGETHER.test(tag));
      draft.tags = ['no humans', 'scenery', ...draft.tags.filter((tag) => tag !== 'scenery')];
      if (mine.length) summaryBox.value = '';
      return;
    }
    const words = { boy: /\b(?:man|men|boy|he|him|his|couple|both|two|they)\b/i, girl: /\b(?:woman|women|girl|she|her|couple|both|two|they)\b/i };
    const alone = (kind) => kind && !draft.people.some((other) => other.tags.includes(kind));
    const me = cast.find((person) => isMe(person.name));
    const myKind = ['boy', 'girl'].find((kind) => (mine[0] ? mine[0].tags.includes(kind) : me && me.set && me.set.kind === kind));
    const both = view === 'with' && !!draft.me;
    if (both) for (const group of [draft, ...draft.people]) drop(group, (tag) => /^(?:pov hands|solo|solo focus|pov|out of frame)$/.test(tag));
    else for (const group of [draft, ...draft.people]) {
      drop(group, (tag) => TOGETHER.test(tag) || (isLoose(group, tag) && alone(myKind) && words[myKind].test(tag)));
    }
    drop(draft, (tag) => PEOPLE.test(tag) || /^(?:\d\+?|multiple |two |three )(?:people|persons|figures)$/.test(tag) || (!both && draft.people.length === 1 && FACING.test(tag)));
    if (both) draft.people.push(draft.me);
    const kinds = ['girl', 'boy', 'other'].map((kind) => [kind, draft.people.filter((person) => person.tags.includes(kind)).length]);
    draft.tags.unshift(...kinds.filter(([, count]) => count).map(([kind, count]) => `${count}${kind}${count > 1 ? 's' : ''}`), ...(draft.people.length === 1 && !(draft.contact && view === 'pov') ? ['solo'] : []), ...(view === 'pov' ? ['pov', ...(HANDS_ON.test(draft.fullSummary) || (touch && touch.hands && touch.viewer) ? ['pov hands'] : [])] : []));
    for (const person of draft.people) {
      if (person.shadow || person.tags.some((tag) => GAZE.test(tag))) continue;
      if (framing() === 'scene' && shotsFor(view).some((shot) => view !== 'pov' || shot.tags.some((tag) => GAZE.test(tag)))) continue;
      person.gaze = view === 'pov' ? 'looking at viewer' : both ? 'looking at another' : 'looking to the side';
      person.tags.push(person.gaze);
    }
    // If the draft drew the player anyway, its summary describes them too.
    for (const person of mine) {
      const kind = ['boy', 'girl'].find((item) => person.tags.includes(item));
      if (alone(kind)) summaryBox.value = summaryBox.value.split(/(?<=[.!?])\s+/).filter((line) => !words[kind].test(line)).join(' ');
    }
  };

  // Flips the draft that's already there, without asking NovelAI again.
  const switchView = (view) => {
    if (!draft || view === (draft.view === 'in' ? 'out' : draft.view)) return;
    applyView(view, true);
    if (framing() !== 'off') nextShot();
    showDraft();
  };

  const clearDraft = () => { draft = null; draftRun += 1; draftButton.disabled = false; showDraft(); };

  // Clothes get a plainer colour as their nearest tag, such as blue coat for navy wool coat.
  const GARMENT = /\b(?:(?:rain|over)?coat|jacket|blazer|cardigan|sweater|jumper|pullover|hoodie|turtleneck|(?:t-|dress |polo )?shirt|blouse|top|vest|waistcoat|suit|tuxedo|(?:mini|sun)?dress|gown|robe|nightgown|jumpsuit|kimono|skirt|pants|trousers|slacks|chinos|jeans|shorts|uniform|scrubs|armou?r|cloak|cape|tunic|apron|overalls|pyjamas|pajamas)s?$/;
  const COLOURS = [
    [/\b(?:navy|dark blue|navy blue)\b/, 'blue'], [/\b(?:charcoal|slate|gray)\b/, 'grey'], [/\b(?:cream|ivory|off-white)\b/, 'white'],
    [/\b(?:burgundy|maroon|crimson)\b/, 'red'], [/\b(?:olive|emerald)\b/, 'green'], [/\b(?:camel|tan|khaki)\b/, 'brown'],
  ];
  const plainGarment = (tag, list) => {
    const garment = tag.match(GARMENT)[0].replace(/^(?:trousers|slacks|chinos)$/, 'pants');
    const plain = COLOURS.reduce((text, [from, to]) => text.replace(from, to), tag);
    const colour = (plain.match(/\b(?:black|white|grey|blue|red|green|brown|yellow|pink|purple|orange|beige)\b/) || [])[0];
    return colour && list.exact(`${colour} ${garment}`);
  };

  // NovelAI reads ordinary words as well as tags, so phrases Danbooru doesn't
  // know stay in. Three kinds are held back: "no" phrases, because the generator
  // would draw the thing itself, people's names, and ages when one is set.
  const namesSomeone = (tag) => [...cast.map((person) => person.name), meBox.value.trim()].some((name) => {
    const first = name.toLowerCase().split(' ')[0];
    return first.length > 2 && first !== 'the' && tag.split(/[^\p{L}\d]+/u).includes(first);
  });
  let blocked = { yours: new Set(), fixed: false };
  let childHere = []; // lorebook people the summary names, whether or not they got a Character line
  const myWords = () => splitTags(banBox.value);
  const asPattern = (words) => words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The image generator doesn't know anyone's name, so names become what it can draw.
  // The player's own name becomes the viewer, or goes.
  const nameless = (text, people, meAs) => {
    const everyone = [...cast, ...people, ...(meBox.value.trim() ? [{ name: meBox.value.trim() }] : [])];
    const called = [];
    for (const person of everyone) {
      const known = castMember(person.name);
      const tags = (people.find((item) => item.name === person.name) || {}).tags || [];
      const kind = (known && known.set && known.set.kind) || ['girl', 'boy'].find((item) => tags.includes(item));
      const young = ageOf(person) && ageOf(person) < 18;
      const word = { girl: young ? 'girl' : 'woman', boy: young ? 'boy' : 'man' }[kind] || 'person';
      const parts = person.name.split(/\s+/).filter((part) => /^\p{Lu}[\p{L}'-]{2,}$/u.test(part) && !/^(?:The|Mrs?|Miss|Doctor|Captain|Lady|Lord|Sir)$/.test(part));
      const keys = ((known && known.aka) || []).filter((key) => /^\p{Lu}[\p{L} '-]{2,}$/u.test(key));
      for (const name of new Set([person.name, ...keys, ...parts])) called.push([name, word, isMe(person.name)]);
    }
    return called.sort((a, b) => b[0].length - a[0].length).reduce((out, [name, word, mine]) => {
      const as = mine ? meAs : `the ${word}`;
      return out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${asPattern(name)}(?![\\p{L}\\p{N}])`, 'giu'), as);
    }, text).replace(/\b(the \w+)(?: \1\b)+/gi, '$1')
      // "A filthy Tamsin" would otherwise turn into "a filthy the woman".
      .replace(/(^|[.!?,] |\b(?:while|and|as|with) )(an?|the) ([a-z-]+) the (?=(?:woman|man|girl|boy|person)\b)/gi, '$1$2 $3 ');
  };
  // Tags and shot phrases: "anna's face" is a woman's face, and anything about the player goes.
  const namelessTags = (tags, people, list) => [...new Set(tags.map((tag) => {
    if (list.exact(tag)) return tag;
    const out = nameless(tag, people, 'the viewer');
    if (out === tag) return tag;
    if (/^the viewer['’]s /.test(out)) return out.replace(/^the viewer['’]s /, '');
    return /\bthe viewer\b/.test(out) ? '' : out.replace(/^the /, '');
  }).filter(Boolean))];
  // Words worth pulling out of a sentence: the common tags, which all exist.
  let sceneTags = null;
  const NOT_FOUND = /^(?:roof|car|window|door|bed|table|desk|city|dark|day|run|bag|key|sad|hug|crowd|party|smile|standing|sitting|girl|boy)$/;
  const commonTags = (list) => {
    sceneTags = sceneTags || new Set(MENU.split('\n').filter((line) => !/^Dressed/.test(line)).flatMap((line) => line.replace(/^[^:]*:/, '').split(',')).map((tag) => tag.trim()).filter((tag) => list.exact(tag)));
    return sceneTags;
  };
  // Danbooru is American, and his stories aren't.
  const BRITISH = { windscreen: 'windshield', pavement: 'sidewalk', torch: 'flashlight', lift: 'elevator', lorry: 'truck', mobile: 'phone', sofa: 'couch' };
  const tagsInside = (text, list) => {
    const words = (text.toLowerCase().match(/[\p{L}'’-]+/gu) || []).map((word) => word.replace('’', '\'')).map((word) => BRITISH[word] || word);
    const found = [];
    for (let i = 0; i < words.length; i += 1) {
      for (let size = 4; size > 0; size -= 1) {
        const part = words.slice(i, i + size);
        if (part.length < size) continue;
        const tag = list.exact(part.join(' '));
        // "She steps back" isn't a flight of steps, and "he watches her" isn't a wristwatch.
        if (tag && size === 1 && /[^s]s$/.test(part[0]) && !/ing$/.test(tag) && (/^(?:she|he|it|who|they|man|woman|girl|boy|viewer)$/.test(words[i - 1] || '') || (/^(?:and|then)$/.test(words[i - 1] || '') && /^(?:back|up|down|at|to|away|him|her|his|the|a|an|over|forward|into|out|off|on|closer|towards?|aside)$/.test(words[i + 1] || '')))) continue;
        if (tag && (commonTags(list).has(tag) || FRAMING.test(tag)) && !(size === 1 && (NOT_FOUND.test(tag) || NOT_FOUND.test(part[0])))) { found.push(tag); i += size - 1; break; }
      }
    }
    return [...new Set(found)];
  };
  // One plain phrase per shot is plenty. The rest are swapped for the real tags in them.
  const shotAsTags = (tags, list) => {
    let phrase = '';
    const out = tags.flatMap((tag, i) => {
      if (list.exact(tag)) return [list.exact(tag)];
      if (FIRM.test(tag)) return [tag];
      if (/\bbackground\b.*\bblur|\bblur\w*\b.*\bbackground\b/.test(tag)) return ['blurry background'];
      if (GAZE.test(tag) || FACE.test(tag) || SOUR.test(tag)) {
        const inside = tagsInside(tag, list);
        return inside.length ? inside : tag.split(' ').length < 4 ? [tag] : [];
      }
      if (i === tags.length - 1) phrase = tag;
      return i === tags.length - 1 ? [tag] : tagsInside(tag, list);
    });
    return [...new Set(out)];
  };
  // A picture of two keeps the words that say so, and what it's a close-up of: "close-up on their hands" isn't any old close-up.
  const OF_TWO = /\b(?:both|two) (?:of them|people|figures|bodies)\b|\bthem both\b|\b(?:the )?couple\b|\btheir (?:\w+ )?(?:hands|bodies|faces|arms|legs|feet|knees|shoulders|backs|fingers|heads|silhouettes)\b|\bbetween them\b|^(?:her|his|hers|the (?:man|woman))\b.*\b(?:him|her|his|hers|the (?:man|woman))\b(?! own\b)/i;
  const shotOfTwo = (tags, list) => {
    const subject = tags.flatMap((tag) => {
      if (list.exact(tag)) return [];
      const [, on] = tag.match(/\b(?:close-?up|focus(?:ed)?|tight|zoomed in) (?:shot )?(?:on|of) (.+)$/i) || [];
      return on ? [`focus on ${on}`] : OF_TWO.test(tag) || /^(?:his|hers|her) on (?:his|her)\b/i.test(tag) ? [tag.replace(/^(?:showing|with|framing) /i, '')] : [];
    });
    const near = subject.length && tags.some((tag) => /\bclose-?up (?:shot )?(?:on|of)\b/i.test(tag)) ? ['close-up'] : [];
    const out = shotAsTags(tags, list);
    return [...new Set([...near, ...out.filter((tag) => !subject.some((words) => words.endsWith(tag)) || list.exact(tag)), ...subject.slice(0, 2)])];
  };
  const CHIN = /\b(?:facial hair|beard|stubble|goatee|m[ou]+stache|sideburns)$/;
  const FACIAL = /\b(?:eyes?|eyewear|glasses|sunglasses|monocle|lips|lipstick|makeup|mole|freckles|beard|stubble|goatee|m[ou]+stache|sideburns|facial|eyebrows?|eyelashes|nose|mouth|cheeks?|face|teeth|forehead|bangs)\b/;
  const VIEWER = /\bviewer\b/i;
  const POSES = /^(?:Doing|Body):/;
  const playersPose = (summary, people, list) => {
    const poses = new Set(MENU.split('\n').filter((line) => POSES.test(line)).flatMap((line) => line.replace(/^[^:]*:/, '').split(',')).map((tag) => list.exact(tag.trim())).filter(Boolean));
    const words = (test) => new Set(summary.split(/(?<=[.!?])\s+/).filter(test).flatMap((line) => line.toLowerCase().match(/[a-z]+/g) || []).map(stem));
    const viewers = /^(?:(?!\b(?:she|her|woman|man|girl|boy)\b)[^.])*?\bthe viewer\b(?!['’]s)/i;
    const theirs = words((line) => viewers.test(line));
    const hers = words((line) => !viewers.test(line));
    return (tag) => (poses.has(tag) || /^\w{3,}ing$/.test(tag)) && !people.some((person) => person.tags.includes(tag)) && tag.split(' ').every((word) => theirs.has(stem(word))) && !tag.split(' ').every((word) => hers.has(stem(word)));
  };
  // A loose action or effect lands on whoever is drawn, so each one needs an owner.
  const EFFECT = /^(?:smoking|burning|on fire|flaming|steaming|exploding|crashing|melting|leaking|dripping|falling|flying|floating|sinking|spinning|glowing|broken|shattered|cracked)$/;
  const SOMEONE = 'woman|man|girl|boy|person|people|figure|driver|viewer|she|he|they|i|you|who|lady|guy|stranger|guard';
  const DOING = { smoking: 'with smoke rising from it', burning: 'on fire', flaming: 'on fire', blazing: 'on fire', steaming: 'with steam rising from it' };
  const LOOKS_LIKE = '(?:(?:red|yellow|orange|blue|green|black|white|grey|gray|silver|brown|gold|wrecked|ruined|crashed|crumpled|overturned|upturned|flipped|upside-down|broken|old|parked|abandoned|burning|burnt)\\s+)*';
  const VERBAL = `(?!(?:a|an|the|her|his|their|its|in|on|at|as|and|while|with|near|beside|by|out|from|to|against|under|quietly|again|cigar\\w*|pipe|weed|gun|barrel|${SOMEONE})\\b)`;
  const OWNED = (word) => new RegExp(`(,)?(\\s*)\\b(${word})\\s+(${LOOKS_LIKE}${VERBAL}[a-z][\\w'-]*)`, 'gi');
  // "a smoking car" becomes "a car with smoke rising from it".
  const nameOwner = (text) => {
    for (const [word, tail] of Object.entries(DOING)) {
      text = text.replace(OWNED(word), (all, comma, gap, found, thing) => `${gap || (comma ? ' ' : '')}${thing} ${tail}`);
    }
    return text.replace(/\b(a)n? (?=([a-z]))/gi, (all, a, next) => (/[aeiou]/i.test(next) === / $/.test(all) && /[aeiou]/i.test(next) ? `${a}n ` : all));
  };
  // True when the text only ever says it about a thing.
  const thingDoes = (tag, text) => {
    const word = tag.replace(/^on /, 'on ');
    if (tag === 'smoking' && /\b(?:cigar\w*|vap(?:e|ing)|joint|ashtray|(?:smoking|her|his|a) pipe)\b/i.test(text)) return false;
    if (OWNED(word).test(text)) return true;
    const subject = text.match(new RegExp(`\\b(?:the|a|an|its|my|our|his|her|their)\\s+(?:[\\w-]+\\s+)?([a-z][\\w-]*)\\s+(?:is |are |was |were |still |keeps? |starts? |now )*${word}\\b`, 'i'));
    return !!subject && !new RegExp(`^(?:${SOMEONE})$`, 'i').test(subject[1]);
  };
  const actionsIn = (list) => {
    const poses = new Set(MENU.split('\n').filter((line) => POSES.test(line)).flatMap((line) => line.replace(/^[^:]*:/, '').split(',')).map((tag) => list.exact(tag.trim())).filter(Boolean));
    return (tag) => poses.has(tag) && !TOGETHER.test(tag) && !/\b(?:hands|hug|another\S*|injury|bruise|bandages)\b/.test(tag);
  };
  const POSTURE = /^(?:sitting|standing|lying|kneeling|squatting|crouching|walking|running)\b/;
  // Things somebody has in their hands or in front of them.
  const PROP = /^(?:laptop|computer|tablet pc|phone|cellphone|smartphone|book|newspaper|magazine|paper|letter|map|notebook|pen|pencil|cup|mug|teacup|glass|drinking glass|wine glass|bottle|plate|bowl|fork|knife|spoon|food|sandwich|cigarette|cigar|gun|handgun|rifle|weapon|sword|bag|briefcase|suitcase|backpack|umbrella|key|keys|camera|guitar|controller|flashlight|towel|tray)$/;
  // Who the draft's own sentences say does a thing, or has it: the player, the other one, or nobody said.
  // Only for two people who can be told apart by he and she.
  const doersIn = (text, others) => {
    const word = myWord();
    const [me, they] = word === 'man' ? ['he|man|boy', 'she|woman|girl'] : ['she|woman|girl', 'he|man|boy'];
    const names = (person) => asPattern(person.split(' ')[0]);
    const mine = new RegExp(`^(?:${me}|viewer|${names(meBox.value.trim() || 'the player')})$`, 'i');
    const subject = new RegExp(`\\b(?:${me}|viewer|${they}|${[meBox.value.trim() || 'viewer', ...others].map(names).join('|')})\\b(?!['’]s\\b)`, 'gi');
    // Nobody is sitting just because it's a sitting room.
    const lines = text.replace(/\b(?:sitting|living|dining|waiting|changing|dressing|meeting|drawing|standing|walking|swimming|sleeping|shopping|parking) (?=(?:room|lamp|stick|pool|bag|car|cent(?:re|er)|lot|table|area)s?\b)/gi, '').split(/(?<=[.!?;])\s+/);
    return (thing) => {
      const found = new Set();
      for (const line of lines) {
        const who = [...line.matchAll(subject)];
        for (const said of line.matchAll(/[a-z][a-z-]*/gi)) {
          if (stem(said[0].toLowerCase()) !== stem(thing)) continue;
          const before = who.filter(({ index }) => index < said.index);
          if (!before.length) continue;
          const near = before[before.length - 1];
          // "She sits by him, smiling" is about her. "By him, who is smiling" isn't.
          const between = line.slice(near.index + near[0].length, said.index);
          const doer = /,\s*(?:\w+ly )?(?:\w+ing\b[^,]*)?$/.test(between) ? before[0] : near;
          found.add(mine.test(doer[0]) ? 'mine' : 'theirs');
        }
      }
      return found.has('mine') && !found.has('theirs');
    };
  };
  const giveOwners = (answer, drawn, list, text, playersOwn = () => false) => {
    const isAction = actionsIn(list);
    const exact = (tag) => list.exact(tag) || tag;
    for (const person of drawn) person.tags = person.tags.filter((tag) => !(EFFECT.test(exact(tag)) && thingDoes(exact(tag), text)));
    const has = (tag) => drawn.some((person) => person.tags.some((own) => exact(own) === tag));
    for (const group of [answer, ...answer.shots]) group.tags = group.tags.filter((tag) => !EFFECT.test(exact(tag))).map((tag) => (list.exact(tag) ? tag : nameOwner(tag)));
    answer.tags = answer.tags.filter((tag) => {
      const name = exact(tag);
      if (!isAction(name) && !GAZE.test(name)) return true;
      if (has(name)) return false;
      // What only the player is doing isn't handed to the one in the picture.
      if (playersOwn(/^\w+ing\b/.test(name) ? name.split(' ')[0] : name.split(' ').pop())) return false;
      if (drawn.length !== 1) return true;
      // One pose each: somebody who's standing isn't sitting as well.
      if (POSTURE.test(name) && drawn[0].tags.some((own) => POSTURE.test(exact(own)))) return false;
      if (!GAZE.test(name) || !drawn[0].tags.some((own) => GAZE.test(own))) drawn[0].tags.push(name);
      return false;
    });
  };

  // ---- Where they are ----
  const VEHICLE = '(?:car|van|taxi|cab|truck|lorry|hatchback|saloon|convertible|volvo|passenger seat|driver[\'’]?s seat|back ?seat)';
  const GETS_IN = new RegExp(`\\b(?:g[eo]t(?:s|ting)?|climb\\w*|slip\\w*|slid\\w*|sink\\w*|sank|jump\\w*|hop\\w*|duck\\w*|settl\\w*|drop\\w*|fall\\w*|fell|bundl\\w*)\\b[^.!?;]{0,30}\\b(?:in|into|inside)\\b[^.!?;]{0,30}\\b${VEHICLE}\\b|\\bstart\\w* the (?:engine|car)\\b|\\b(?:behind|at) the wheel\\b|\\bbuckl\\w+ (?:up|in|my|his|her)\\b|\\b(?:i|he|she|we|they)(?:['’](?:m|re|s))? (?:\\w+ ){0,2}(?:drive|drives|driving|drove)\\b|\\b(?:i|we|he|she|they) pull\\w* (?:the car )?(?:out of|away from) the (?:lot|kerb|curb|car park|driveway|space)\\b`, 'i');
  const GETS_OUT = new RegExp(`\\b(?:g[eo]t(?:s|ting)?|climb\\w*|step\\w*|jump\\w*|hop\\w*|slip\\w*|slid\\w*)\\b[^.!?;]{0,20}\\bout\\b(?= of (?:the|my|his|her|our) (?:\\w+ )?${VEHICLE}\\b| and\\b| into\\b| onto\\b|[,.;]|$)|\\b(?:leav|exit)\\w+ the ${VEHICLE}\\b|\\b(?:walk|step|stroll|run|ran|jog|sprint|stride|strode|follow)\\w* (?:[\\w'’]+ ){0,4}?(?:into|inside|through (?:the|a|an)|up the (?:steps|stairs|path|drive)|down the (?:hall|hallway|corridor|stairs|street|pavement))\\b`, 'i');
  // "They drove me mad", "what drives her", "it drove him up the wall" and "drove a wedge" have no car in them.
  const DRIVE = '\\b(?:driv(?:e|es|en|ing)|drove)\\b';
  const BY_ROAD = `(?:\\w+ly )?(?:home|back|there|here|away|over|across|around|round(?! the (?:bend|twist))|through|into|everywhere|straight|all the way|off|past|down|up(?! the wall)|out (?:to|of (?:town|the))|to (?!(?:the (?:edge|brink|limit)|drink|distraction|despair|madness|tears|\\w+ (?:it|him|her|them|me|you|us)\\b))(?:the|a|an|my|his|her|our|their|work|school|[A-Z]))`;
  const NO_CAR = new RegExp(`${DRIVE}(?= (?:me|him|them|you|people|everyone|myself|himself|herself|themselves)\\b(?! ${BY_ROAD})| her(?=\\s*(?:$|[,.;!?]))| her (?:is|was|on|forward)\\b| (?:[\\w'’-]+ ){1,4}?(?:mad|crazy|insane|nuts|bananas|bonkers|wild|potty|batty|barmy|up the wall|(?:a)?round the (?:bend|twist)|out of (?:my|his|her|their|your|our) (?:mind|skull|tree)|to (?:the (?:edge|brink|limit)|drink|distraction|despair|madness|tears))\\b| (?:a|an|the|my|his|her|their) (?:[\\w-]+ )?(?:wedge|bargain|point|knife|blade|nail|stake|sword|spike|needle|fist|elbow|knee|heel|shoulder|message|lesson)\\b| at(?=\\s*(?:$|[,.;!?])))`, 'g');
  const noCar = (text) => text.replace(NO_CAR, 'made');
  // In a room of the house, up the stairs, in bed or under the shower, they're not in a car any more, whether or not the story said they got out.
  const INDOORS = (text) => {
    const found = [...text.matchAll(INSIDE_NOW)].filter(({ index, 0: all }) => /\b(?:I|[Ww]e|[Ss]he|[Hh]e|[Tt]hey|[A-Z][a-z]+)\b/.test(text.slice(0, index)) && !NOT_REALLY.test(text.slice(0, index)) && !/\b(?:of|about|like)\s*$/.test(text.slice(0, index)) && all);
    return found.length ? found[found.length - 1].index : -1;
  };
  // What the story tells since it last put them in a car, or nothing once they get out.
  const stillDriving = (text) => {
    let since = '';
    for (const sentence of text.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/gm, ' ').split(/[.!?\n]+/)) {
      const [ins, out] = [GETS_IN, GETS_OUT].map((test) => { const found = noCar(sentence).match(test); return found ? found.index : -1; });
      const outs = Math.max(out, INDOORS(sentence));
      if (ins >= 0 || outs >= 0) since = ins > outs ? ' ' : '';
      if (since) since += `${sentence} `;
    }
    return since;
  };
  // Follows them from place to place, the way outfits are followed. The first word of each group is its tag.
  const PLACES = Object.entries({
    out: ['street|road|pavement|sidewalk|lane|avenue', 'alley|alleyway', 'park', 'garden|yard|courtyard', 'forest|woods|woodland', 'beach|shore', 'drawbridge', 'bridge|footbridge', 'rooftop|roof', 'balcony|terrace', 'parking lot|car park', 'pier|dock|docks|wharf|quay|harbour|harbor|jetty', 'field|meadow', 'market', 'town square|square|plaza', 'graveyard|cemetery|churchyard', 'hill|hillside|mountainside', 'driveway', 'riverbank|towpath'],
    room: ['kitchen', 'living room|sitting room|lounge|front room', 'bedroom', 'bathroom|toilet|toilets', 'hallway|hall|corridor|landing', 'stairs|staircase|stairwell', 'office|study', 'basement|cellar', 'attic|loft', 'lobby|foyer', 'elevator|lift', 'ballroom', 'dining room', 'locker room|changing room', 'garage', 'prison cell|cell', 'throne room', 'belfry|bell tower'],
    building: ['mall|shopping mall|shopping centre|shopping center|shopping arcade', 'pool|swimming pool|swimming baths', 'church|chapel|cathedral', 'warehouse', 'hotel', 'restaurant|diner|takeaway', 'cafe|café|coffee shop', 'bar (place)|pub|bar|tavern|inn', 'shop|store|supermarket', 'house|cottage|mansion|villa|safe house|safehouse', 'apartment|flat', 'hospital', 'library', 'museum', 'train station|station|platform', 'airport', 'school', 'castle|palace', 'theater|theatre|cinema', 'nightclub|club', 'bank', 'embassy', 'factory', 'barn', 'cabin|hut', 'tent', 'gym'],
  }).flatMap(([kind, groups]) => groups.map((words) => ({ kind, tag: words.split('|')[0], words: words.split('|').filter((word) => !/\(/.test(word)) })));
  const OUTSIDE = { kind: 'out', tag: 'outdoors', words: ['outside', 'outdoors'] };
  const PLACE_WORD = PLACES.flatMap(({ words }) => words).sort((a, b) => b.length - a.length).join('|');
  const placeNamed = (word) => PLACES.find(({ words }) => words.includes(word.toLowerCase())) || OUTSIDE;
  const THE_PLACE = `(?:the|a|an|my|his|her|our|their|this|that)\\s+((?:[\\w'’-]+\\s+){0,3}?(${PLACE_WORD}))\\b(?!['’]s\\b|\\s+(?:door|doors|edge|ledge|wall|window|steps|floor|table|light|lights|lamp|gate|gates|key|keys|staff|owner)\\b)`;
  const GOING = '(?:g[eo]t(?:s|ting)?|go(?:es|ing)?|went|come|comes|coming|came|step\\w*|walk\\w*|head(?:s|ed)|run|runs|running|ran|climb\\w*|slip\\w*|duck\\w*|hurr\\w+|stroll\\w*|strid\\w+|strode|emerg\\w+|burst\\w*|rac(?:e|es|ed|ing)|push\\w*|mov(?:e|es|ed|ing)|cross\\w*|follow\\w*|stumbl\\w+|sneak\\w*|crept|creep\\w*|wander\\w*|lead|leads|led|leading|(?:mak\\w+|made) (?:my|our|his|her|their|the) way)';
  // Walking down a street puts them on it. Walking down some stairs, or through a shop, doesn't say they're still there.
  const THE_WAY = `(?:the|a|an|my|his|her|our|their|this|that)\\s+((?:[\\w'’-]+\\s+){0,3}?(${PLACES.filter(({ kind }) => kind === 'out').flatMap(({ words }) => words).sort((a, b) => b.length - a.length).join('|')}))\\b(?!['’]s\\b)`;
  // Out of a building, or off a lift, without saying what's outside.
  const GETS_CLEAR = new RegExp(`\\b${GOING}\\b[^.!?;]{0,30}?\\b(?:out of|out through|out by) (?:the|this|that|my|his|her|our|their) (?:\\w+ )?(?:building|place|premises|(?:front|back|side) door|door|entrance)\\b|\\b${GOING}\\b[^.!?;]{0,30}?\\bout (?:the|a) (?:\\w+ )?(?:door|exit)\\b|\\b(?:leav(?:e|es|ing)|left|exit(?:s|ed|ing)?) (?:the|this|that) building\\b`, 'gi');
  const PASSES = /^(?:elevator|stairs)$/; // nobody stays in one of these
  const STEPS_OFF = /\b(?:step\w*|g[eo]t(?:s|ting)?|walk\w*|com(?:e|es|ing)|came) (?:\w+ )?(?:out|off)\b|\b(?:open|slid|slide|part)\w* the doors?\b|\bdoors? (?:\w+ )?(?:open|slid|slide|part)\w*\b/i;
  const APART = /\b(?:comms?|earpiece|headset|walkie[- ]talkie|radio|in (?:my|her|his) ear|over the (?:line|phone)|down the phone)\b/i;
  const ARRIVES = new RegExp(`\\b${GOING}\\b(?:(?!\\b(?:towards?|for|past|up to)\\b)[^.!?;]){0,45}?\\b(?:into|onto|inside|to|in)\\s+${THE_PLACE}|\\b${GOING}\\b(?:(?!\\b(?:towards?|for|past|to)\\b)[^.!?;]){0,30}?\\b(?:along|down|up|across|over|through)\\s+${THE_WAY}|\\b(?:enter(?:s|ed|ing)?|reach(?:es|ed|ing)?|arriv\\w+ (?:at|in))\\s+${THE_PLACE}|\\b${GOING}\\b(?:\\s+\\w+){0,2}?\\s+(outside)\\b(?! (?:the|a|an|my|his|her|our)\\b)|\\b(?:sit|sits|sat|sitting|stay|stays|stayed|staying|wait|waits|waited|waiting|settl\\w+)\\b[^.!?;,]{0,45}?\\b(?:in|inside)\\s+${THE_PLACE}`, 'gi');
  const LEAVES = new RegExp(`\\b(?:leav(?:e|es|ing)|left|exit(?:s|ed|ing)?|flee|flees|fled)\\s+${THE_PLACE}|\\b${GOING}\\b[^.!?;,]{0,30}?\\bout of\\s+${THE_PLACE}`, 'gi');
  const NOT_REALLY = /\bminute(?:['’]?s)?['’]?\s*$|\b(?:a|an|the)\s+(?:(?:short|long|quick|brief)\s+)?$|\b(?:want\w*|wish\w*|need\w*|should|could|would|will|shall|might|may|must|can|cannot|to|if|before|until|once|not|never|without|instead of|let['’]?s|imagin\w+|remember\w*|n['’]t)\b(?:\s+[\w'’]+){0,3}\s*$|['’]ll(?:\s+\w+){0,3}\s*$|n['’]t(?:\s+\w+){0,3}\s*$|\b(?:had|['’]d)(?:\s+\w+){0,2}\s*$|['’]d(?:\s+\w+){0,2}\s*$/i;
  // Into the shower, or into the bathroom with an armful of clothes. The word itself isn't a place on the list.
  const TO_WASH = new RegExp(`\\b${GOING}\\b[^.!?;]{0,30}?\\b(?:into|in|under) the (?:hot |warm |cold )?(?:shower|bath|bathtub|tub)\\b(?!room)`, 'gi');
  const CARRIES = new RegExp(`\\b(?:took|take|takes|taking|br(?:ing|ings|inging|ought)|carr(?:y|ies|ied|ying))\\b[^.!?;]{0,45}?\\b(?:(?:into|to)\\s+${THE_PLACE}\\s+with (?:me|us|him|her|them)|into\\s+${THE_PLACE})\\b`, 'gi');
  // Up or down the stairs leaves the room, and the next room somebody is said to be in is where they are.
  const LEVEL = new RegExp(`\\b${GOING}\\b(?:\\s+(?:back|straight|right|quietly|slowly))?\\s+(?:upstairs|downstairs|(?:up|down) the stairs)\\b`, 'gi');
  const FOUND_IN = new RegExp(`\\b(?:is|was|are|were|sat|stood|sitting|standing|waiting|lay|lying)\\b[^.!?;,]{0,25}?\\b(?:in|inside)\\s+${THE_PLACE}`, 'gi');
  const ONLY_THOUGHT = /\b(?:th(?:ink|inks|inking|ought)|guess\w*|suppos\w*|hear\w*|knew|know\w*|wonder\w*|hop(?:e|ed|ing)|used to)\b/i;
  const AT_HOME = 'kitchen|living room|sitting room|lounge|front room|bedroom|bathroom|toilet|hallway|hall|landing|dining room|basement|cellar|attic|loft';
  const INSIDE_NOW = new RegExp(`\\b${GOING}\\b(?:\\s+(?:back|straight|right|quietly|slowly))?\\s+(?:upstairs|downstairs)\\b|\\b${GOING}\\b(?:(?!\\b(?:towards?|for|past|up to)\\b)[^.!?;]){0,45}?\\b(?:into|inside|to)\\s+(?:the|a|an|my|his|her|our|their)\\s+(?:[\\w'’-]+\\s+){0,2}?(?:${AT_HOME}|shower|bath|bathtub|bed)\\b|\\b${GOING}\\b[^.!?;]{0,20}?\\b(?:into|inside)\\s+(?:the|a|an|my|his|her|our|their)\\s+(?:[\\w'’-]+\\s+){0,2}?(?:house|flat|apartment|hotel|shop|store|restaurant|cafe|café|pub|bar|church|hospital|library|station|building)\\b(?! (?:park|parking|lot))`, 'gi');
  const whereabouts = (text, hersOnly = false) => {
    let his = false;
    let split = false; // he went somewhere on his own
    let here = null;
    let since = ''; // what's told from the moment they got there
    let cut = false; // a new scene began
    let outer = null; // the shopping centre a shop is in
    let between = false; // off up or down the stairs, and not said to be anywhere yet
    const left = [];
    const names = cast.map((person) => person.name.split(' ')[0]).filter((name) => /^[A-Z]\w+$/.test(name));
    const someone = new RegExp(`\\b(?:i|we|she|he|${names.join('|') || 'we'})\\b`, 'i');
    const speechless = text.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/gm, ' ');
    for (const line of speechless.split('\n')) {
      if (/^\s*(?:\*\s*){3}$|^\s*⁂\s*$|\(New scene\)/.test(line)) { here = null; since = ''; cut = true; left.length = 0; continue; }
      his = /^\s*\([^)]*turn\)/.test(line) || /^\s*~/.test(line);
      for (const said of line.replace(/^\s*\([^)]*turn\)/, ' I ').split(/(?<=[.!?;])\s+/)) {
        if (NEW_SCENE.test(said)) { here = null; since = ''; cut = true; left.length = 0; }
        since += `${said} `;
        // With the two of them apart and talking over a radio, only the one in the picture says where the picture is.
        const alone = his && !new RegExp(`\\b(?:we|us|our|together|you|her|him|them|${names.join('|') || 'we'})\\b(?!['’]s)`, 'i').test(said);
        if (hersOnly && alone) continue;
        if (here && PASSES.test(here.tag) && STEPS_OFF.test(said)) { left.push(here); here = null; }
        const clear = [...said.matchAll(GETS_CLEAR)].map((found) => ({ clear: true, at: found.index, words: [] }));
        const washes = here && here.tag === 'locker room' ? [] : [...said.matchAll(TO_WASH)].map((found) => ({ arrives: true, at: found.index, words: ['bathroom', 'bathroom'] }));
        const levels = [...said.matchAll(LEVEL)].map((found) => ({ level: true, at: found.index, words: [] }));
        const finds = between && !ONLY_THOUGHT.test(said) ? [...said.matchAll(FOUND_IN)].map((found) => ({ arrives: true, at: found.index, words: found.slice(1).filter(Boolean) })).filter(({ words }) => placeNamed(words[words.length - 1]).kind === 'room') : [];
        const steps = [...levels, ...clear, ...washes, ...finds, ...[[ARRIVES, true], [CARRIES, true], [LEAVES, false]].flatMap(([test, arrives]) => [...said.matchAll(test)].map((found) => ({ arrives, at: found.index, words: found.slice(1).filter(Boolean) })))]
          .filter(({ at }) => someone.test(said.slice(0, at)) && !NOT_REALLY.test(said.slice(0, at))).sort((a, b) => a.at - b.at);
        for (const { arrives, words, clear: out, level } of steps) {
          between = !!level;
          if (level) {
            if (here && here.kind === 'room') { left.push(here); here = null; since = `${said} `; }
            continue;
          }
          if (out) {
            if (here && here.kind !== 'out') left.push(here);
            here = { ...OUTSIDE, said: 'outside', told: said.replace(/\s+/g, ' ').trim().slice(0, 200), implied: true };
            since = `${said} `;
            outer = null;
            continue;
          }
          if (alone && arrives) split = true;
          const spot = { ...placeNamed(words[words.length - 1]), said: words[0].toLowerCase(), told: said.replace(/\s+/g, ' ').replace(/^[~\s]+/, '').trim().slice(0, 200) };
          const old = here && here.tag !== spot.tag ? here : null;
          if (!arrives) {
            left.push(spot);
            const from = here;
            since = `${said} `;
            if (from && from.tag !== spot.tag && spot.kind === 'out' && from.kind !== 'out') { left.push(from); here = { ...OUTSIDE, said: 'outside', told: spot.told, implied: true }; } else if (!from || from.tag === spot.tag) here = spot.kind !== 'building' ? null : outer && outer.tag !== spot.tag ? { ...outer, told: spot.told, implied: true } : { ...OUTSIDE, said: 'outside', told: spot.told, implied: true };
            outer = null;
            continue;
          }
          if (spot.tag === 'mall' || spot.kind === 'out') outer = null;
          else if (here && here.tag === 'mall') outer = here;
          if (old && !(spot.kind === 'room' && old.kind === 'building') && old !== outer && !old.implied) left.push(old);
          for (let i = left.length - 1; i >= 0; i -= 1) if (left[i].tag === spot.tag) left.splice(i, 1); // back again
          if (!here || here.tag !== spot.tag) since = `${said} `;
          here = spot;
        }
      }
    }
    // Out of the door is only a guess at where they are, so it doesn't last, and a ride beats it.
    if (here && here.implied && (since.length > 600 || RIDES.test(since))) here = null;
    if (split && !hersOnly && APART.test(text.slice(-6000))) {
      const hers = whereabouts(text, true);
      if (hers.here || hers.left.length) return hers;
    }
    return { here, left: left.filter((spot) => !here || spot.tag !== here.tag).slice(-6), since, cut };
  };
  // A long dinner outlasts the page: NovelAI's editor lets go of the line where they walked in. So the place is saved,
  // and used while the same story hasn't moved them, or started a new scene, since.
  const placeKey = () => `place:${storyKey()}`;
  const keepPlace = (spots, driving) => {
    const story = storyNow();
    if (spots.here && spots.here.implied) { GM_setValue(placeKey(), null); return spots; }
    if (spots.here) {
      const { kind, tag, words, said, told } = spots.here;
      GM_setValue(placeKey(), { kind, tag, words, said, told, from: signs(story), size: story.length });
      return spots;
    }
    const saved = GM_getValue(placeKey(), null);
    const moved = driving || spots.left.length || spots.cut;
    if (!saved || moved || !Array.isArray(saved.from) || goneFrom(saved.from, story, saved.size)
      || story.includes(saved.from[0])) { // the start is still there, so he took the line out himself
      if (saved) GM_setValue(placeKey(), null);
      return spots;
    }
    return { ...spots, here: { ...saved } };
  };
  const RIDES = /\b(?:car|van|taxi|cab|truck|lorry|vehicle|hatchback|train|bus|coach|tram|plane|aeroplane|airplane|helicopter|boat|ship|ferry|passenger seat|back ?seat|driver['’]?s seat)s?\b/i;
  // A place the draft made up: nothing told since they got where they are so much as mentions it.
  const madeUp = (answer, { here, since }) => {
    const told = `${here ? here.told : ''} ${since}`;
    const said = `${answer.place.where} ${answer.place.tags.join(' ')}`;
    const spots = [];
    if (RIDES.test(said) && !RIDES.test(told)) spots.push({ kind: 'ride', tag: 'car', said: 'a vehicle', words: ['car', 'van', 'taxi', 'cab', 'truck', 'lorry', 'vehicle', 'hatchback', 'bus', 'tram', 'plane', 'aeroplane', 'airplane', 'helicopter', 'boat', 'ferry', 'dashboard', 'windshield', 'windscreen', 'seatbelt', 'steering wheel', 'passenger seat', 'back seat', 'backseat', 'driver\'s seat', 'rear-view mirror', 'train', 'train interior'] });
    if (here && here.tag !== 'outdoors' && !namesPlace(said, here)) {
      const named = answer.place.where.match(new RegExp(`\\b(?:in|inside|at)\\s+(?:an?|the)\\s+(?:[\\w-]+\\s+){0,3}?(${PLACE_WORD})\\b`, 'i'));
      const spot = named && placeNamed(named[1]);
      if (spot && !(here.kind === 'room' && /^(?:house|apartment|cabin)$/.test(spot.tag)) && (spot.kind === 'building' || (spot.kind === 'room' && here.kind === 'out')) && !namesPlace(told, spot)) spots.push({ ...spot, said: named[1] });
    }
    return spots;
  };
  const namesPlace = (text, { words }) => new RegExp(`\\b(?:${words.join('|')})s?\\b`, 'i').test(text);
  const ON_IT = /^(?:beach|bridge|drawbridge|rooftop|balcony|pier|stairs|hill|driveway|riverbank|street)$/;
  const inPlace = ({ tag, said, kind }) => (tag === 'outdoors' ? 'outside' : `${ON_IT.test(tag) && tag !== 'street' ? 'on' : 'in'} ${/^[aeiou]/.test(said) ? 'an' : /s$/.test(said) ? 'the' : 'a'} ${said}${kind === 'out' ? ' outdoors' : ''}`);
  const whereLine = ({ here, left, since = '' }, driving = false) => {
    const rides = driving ? '' : ' They are not in a car or any other vehicle.';
    if (!here) return driving || RIDES.test(since) ? '' : 'Nobody has got into a car or any other vehicle, so Place can\'t be one.\n\n';
    if (!left.length) return `Where they are now: ${here.tag === 'outdoors' ? 'outside' : `the ${here.said}`}, because the story says: ${here.told}\nUnless the story since then takes them somewhere else, Place must be there.${RIDES.test(since) ? '' : rides}\n\n`;
    const old = [...new Set(left.map(({ said }) => said))].join(', ');
    return `Where they are now: ${here.tag === 'outdoors' ? 'outside' : `the ${here.said}`}, because the story says: ${here.told}\nThey have left: ${old}. Unless the moment to draw takes them somewhere else, Place must be ${here.tag === 'outdoors' ? 'outside' : `the ${here.said}`}, and nothing from the places they have left may be in any line.${RIDES.test(since) ? '' : rides}\n\n`;
  };
  // The draft sometimes stays behind when the story moves on. Nothing here runs unless it names a place they've left and not the one they're in.
  const catchUp = (answer, { here, left: gone, since: toldSince = '' }, list, invented = [], scene = '') => {
    if (!here && !invented.length) return '';
    if (!here) here = { kind: '', tag: '', said: '', told: '', words: ['(?!)'] };
    const left = [...gone, ...invented];
    // Even when the place is right, "the empty pool behind them" can hang on in a shot.
    const behind = (tag) => !left.some((spot) => namesPlace(tag, spot)) || namesPlace(tag, here);
    for (const group of [...answer.shots, ...answer.people]) group.tags = group.tags.filter(behind);
    const said = `${answer.place.where} ${answer.place.tags.join(' ')}`;
    const stuck = left.filter((spot) => namesPlace(said, spot));
    if (!stuck.length || here.tag && here.tag !== 'outdoors' && namesPlace(said, here)) return '';
    // From one room to another in the same house, a room the story has named since is more likely right than the last step that was spotted.
    if (here.kind === 'room' && stuck.every((spot) => spot.kind === 'room' && !invented.includes(spot) && namesPlace(toldSince, spot))) return '';
    // Any moment of the latest passage will do, so a room it was really in a moment ago is fine too.
    const wasIn = (spot) => spot.kind === 'room' && !invented.includes(spot) && (namesPlace(scene, spot) || (spot.tag === 'bathroom' && /\b(?:out of|in|under) the (?:shower|bath|bathtub|tub)\b/i.test(scene)));
    if (here.kind === 'room' && stuck.every(wasIn)) return '';
    const wrong = new Set(answer.place.tags.filter((tag) => !/^(?:day|night|evening|sunset|dusk|dawn|morning|rain|snow|fog|dark|dim lighting)$/.test(tag)));
    const inside = here.kind !== 'out';
    const known = !!here.tag;
    const stays = (tag) => !wrong.has(tag) && !stuck.some((spot) => namesPlace(tag, spot))
      && !(!known ? /(?!)/ : inside ? /^outdoors$/ : /^indoors$|\binterior\b|\b(?:ceiling|floor|tiles?|tiled|wallpaper|carpet)\b|\bwall$|^(?:open |doorway|window$|from window)/).test(tag);
    for (const group of [answer, ...answer.shots, ...answer.people]) group.tags = group.tags.filter(stays);
    answer.details = answer.details.filter(stays);
    const now = known ? inPlace(here) : '';
    answer.place = { where: now, tags: !known ? [] : [...new Set([list.exact(here.tag) || here.tag, inside ? 'indoors' : 'outdoors'])] };
    const old = stuck.flatMap(({ words }) => words).join('|');
    const spot = new RegExp(`\\b(?:in|inside|at|by|beside|near|on|around)\\s+(?:the edge of\\s+)?(?:an?|the)\\s+(?:[\\w-]+\\s+){0,4}?(?:${old})\\b(?: of (?:an?|the|his|her|my|their) (?:[\\w-]+ ){0,2}?(?:${old})\\b)?`, 'gi');
    answer.summary = answer.summary.replace(spot, now);
    answer.now = answer.now.replace(spot, now);
    answer.summary = answer.summary.split(/(?<=[.!?])\s+/).filter((line) => !stuck.some((place) => namesPlace(line, place))).join(' ');
    if (known && !answer.summary.includes(now)) answer.summary = `${answer.summary.trim()} The whole scene is ${now}.`.trim();
    const wild = invented.includes(stuck[stuck.length - 1]);
    if (wild) return `\nThe draft made up ${stuck[stuck.length - 1].said}, so it came out.${known ? ` They're ${now}, because the story says: ${here.told.slice(0, 160)}` : ''}`;
    return `\nThe draft was still at ${stuck[stuck.length - 1].said}, so it was moved on, because the story says: ${here.told.slice(0, 160)}`;
  };
  // Something stubbed out, holstered or put away stays that way until the story picks it up again.
  const PUT_AWAY = (thing) => new RegExp(`\\b(?:put(?:s|ting)?|set(?:s|ting)?|laid|lay(?:s|ing)?) (?:\\w+ ){0,4}?(?:down|away|out|back)\\b|\\b(?:stub|grind|ground|crush|flick|toss|threw|throw|drop|pocket|holster|lower|discard|extinguish|snuff|tuck|stow|hand)\\w* (?:[\\w'’]+ ){0,4}?(?:${thing})`, 'i');
  const THINGS = { cigarette: 'cigarettes?|smoke|cigar', gun: 'guns?|pistol|handgun|revolver|weapon', handgun: 'guns?|pistol|handgun|revolver|weapon', cup: 'cup|mug', phone: 'phone|mobile' };
  const finishedWith = (text) => {
    const lines = text.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/gm, ' ').split(/(?<=[.!?])\s+|\n+/);
    return (tag) => {
      const thing = /^(?:smoking|smoke|cigarette|smoke rising from cigarette)$/.test(tag) ? 'cigarette' : /^aiming\b/.test(tag) ? 'gun' : (tag.match(/^(?:holding|carrying) (?:[\w-]+ )*?([\w-]+)$/) || [])[1];
      if (!thing) return false;
      const words = THINGS[thing] || asPattern(thing);
      const last = lines.filter((line) => new RegExp(`\\b(?:${words})\\b`, 'i').test(line)).pop();
      return !!last && PUT_AWAY(words).test(last);
    };
  };
  const MOVES = /\b(?:g[eo]t(?:s|ting)? (?:back )?(?:in|into|out|to|inside)|climb\w*|step(?:s|ped|ping)? (?:in|out|into|through|inside|onto)|walk\w*|arriv\w*|enter\w*|leav(?:e|es|ing)|left the|head(?:s|ed|ing)? (?:in|out|into|back|for|to|towards?)|follow\w*|pull(?:s|ed|ing)? (?:up|over|away|out of|into)|park\w*|driv\w+|drove|sink\w* into|passenger seat|start\w* the engine|through the door|upstairs|downstairs|reach(?:es|ed)? the)\b/i;
  const movesIn = (text) => text.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/gm, ' ').split(/(?<=[.!?])\s+|\n+/).map((line) => line.trim()).filter((line) => MOVES.test(noCar(line))).slice(-14).map((line) => line.replace(/\s+/g, ' ').slice(0, 220));
  const CARLESS = /^(?:indoors|outdoors|(?:desk |table |floor |bedside )?lamp|curtains|(?:coffee )?table|desk|couch|sofa|bed|bookshelf|fireplace|chandelier|armchair|chair|on (?:chair|couch|bed)|rug|door(?:way)?|open door|stairs|balcony|building interior|(?:living|bed|bath|hotel )\s?room|room|office|kitchen|hallway|cafe|restaurant|library|lobby|windowsill)$/;

  // ---- What's his stays his ----
  // Goes through the story and notes who owns each kind of garment, by the nearest my, her or your before it.
  const whoWears = (text, drawn) => {
    const me = (meBox.value.trim() || 'Player').toLowerCase();
    const turn = `(${me}'s turn)`;
    const lower = asTags(text.toLowerCase().replace(/’/g, '\''));
    const mine = new Set();
    const hers = new Set();
    if (!lower.includes(turn)) return { mine, hers };
    const first = me.split(' ')[0];
    const names = drawn.length === 1 ? drawn[0].name.toLowerCase().split(' ') : [];
    for (const line of lower.split('\n')) {
      const myTurn = line.startsWith(turn);
      for (const sentence of line.replace(turn, '').split(/[.!?]+/)) {
        let owner = null;
        let before = '';
        for (const word of sentence.match(/[a-z][a-z'-]*/g) || []) {
          const bare = word.replace(/'s$/, '');
          if (/^(?:i|my|i'm|i've|i'd|i'll)$/.test(word)) owner = myTurn ? mine : hers;
          else if (/^(?:you|your|you're)$/.test(word)) owner = myTurn ? hers : mine;
          else if (/^(?:she|her|she's)$/.test(word)) owner = myTurn ? hers : null;
          else if (/^(?:he|his|he's)$/.test(word)) owner = myTurn ? null : mine;
          else if (bare === first) owner = mine;
          else if (names.includes(bare)) owner = hers;
          const kind = before !== 'no' && !(word === 'tie' && /^(?:i|to|you|she|he|and i)$/.test(before)) && KINDS.find((item) => item.test(word));
          if (kind && owner) owner.add(kind);
          before = word;
        }
      }
    }
    return { mine, hers };
  };
  // The whole story as it stands on the page, so it doesn't depend on how much of it NovelAI was given.
  const storyTurns = (dropSpeech) => {
    const editor = storyEditor();
    const me = meBox.value.trim() || 'Player';
    return editor ? readEditor(editor).slice(-200000).split('\n').map((line) => `${/^\s*~/.test(line) ? `(${me}'s turn) ` : ''}${tidy(line, dropSpeech)}`).join('\n') : '';
  };
  // The scene is one long line in its box, so each part is looked up in the story again to see whose turn it came from.
  const sceneTurns = (scene) => {
    const editor = storyEditor();
    const me = meBox.value.trim() || 'Player';
    const lines = (editor ? readEditor(editor) : '').split('\n').map((line) => ({ his: /^\s*~/.test(line), text: tidy(line, speechBox.checked) })).filter((line) => line.text);
    if (!lines.some((line) => line.his)) return [{ his: false, text: scene, plain: true }];
    const parts = [];
    let at = lines.length - 1;
    // From the end backwards, so a sentence that's been said before counts as its latest use.
    for (const piece of (scene.match(/[^.!?]+[.!?]*\s*/g) || [scene]).reverse()) {
      const words = piece.trim();
      let found = -1;
      if (/[\p{L}\d]/u.test(words)) for (let i = at; i >= 0 && found < 0; i -= 1) if (lines[i].text.includes(words)) found = i;
      if (found >= 0) at = found;
      const line = found >= 0 ? found : parts.length ? parts[0].line : at;
      if (parts.length && parts[0].line === line) parts[0].text = piece + parts[0].text;
      else parts.unshift({ line, his: lines[line].his, text: piece });
    }
    return parts.map((part) => ({ his: part.his, text: part.text.trim(), label: part.his ? `(${me}'s turn)` : '(Reply)' }));
  };
  const markTurns = (text) => sceneTurns(text).map((part) => (part.plain ? part.text : `${part.label} ${part.text}`)).join('\n');
  // Who did what, by the last I, he, she, you or name before each word.
  const whoDid = (scene, recent, drawn) => {
    const me = (meBox.value.trim() || 'Player').toLowerCase();
    const label = `(${me}'s turn)`;
    const parts = sceneTurns(scene);
    if (parts[0].plain) return null;
    const lines = [...recent.toLowerCase().split('\n').map((line) => ({ his: line.startsWith(label), text: line.replace(label, '') })).filter((line) => !line.his), ...parts];
    const mine = new Set();
    const theirs = new Set();
    const first = me.split(' ')[0];
    const names = drawn.flatMap((person) => person.name.toLowerCase().split(' '));
    const kindOfPerson = (person) => ((castMember(person.name) || {}).set || {}).kind || (person.tags.includes('boy') ? 'boy' : 'girl');
    const myKind = ((castMember(me) || {}).set || {}).kind || 'boy';
    const alike = drawn.some((person) => kindOfPerson(person) === myKind); // then "he" could be either of them
    const myWord = myKind === 'girl' ? /^(?:she|she's|she'd)$/ : /^(?:he|he's|he'd)$/;
    for (const { his, text } of lines) {
      for (const sentence of text.toLowerCase().replace(/’/g, '\'').split(/[.!?;]+/)) {
        // "I hand her the menu" is about both of them.
        const between = his && /\b(?:her|him|them|you|your|us|we)\b/.test(sentence);
        let owner = his ? [mine] : [theirs];
        for (const word of sentence.match(/[a-z][a-z'-]*/g) || []) {
          const bare = word.replace(/'s$/, '');
          if (/^(?:i|i'm|i've|i'd|i'll)$/.test(word)) owner = his ? [mine] : [theirs];
          else if (/^(?:we|we're|we'd|they|they're)$/.test(word)) owner = [mine, theirs];
          else if (/^(?:you|you're)$/.test(word)) owner = his ? [theirs] : [mine];
          else if (bare === first || (!his && myWord.test(word))) owner = bare !== first && alike ? [mine, theirs] : [mine];
          else if (names.includes(bare) || /^(?:she|he|she's|he's)$/.test(word)) owner = [theirs];
          else for (const set of between ? [mine, theirs] : owner) set.add(stem(word));
        }
      }
    }
    return { mine, theirs };
  };
  const SMALL = /^(?:on|in|to|own|the|a|an|at|of|with|up|down|back|over|out|behind|holding|hands?|light|slight|another's)$/;
  const SHY = /\b(?:blush\w*|embarrass\w*|flustered|shy|bashful|sheepish)\b/;
  // Something the player did, and nobody else, isn't theirs to do in the picture.
  const playersDeed = (did, list) => {
    if (!did) return () => false;
    const isAction = actionsIn(list);
    const has = (set, tag) => {
      if (SHY.test(tag)) return [...set].some((word) => /^(?:blush|embarrass|fluster|shy|bashful|sheepish)/.test(word));
      const words = tag.split(' ').filter((word) => !SMALL.test(word));
      return !!words.length && words.every((word) => set.has(stem(word)));
    };
    return (tag) => {
      const name = list.exact(tag) || tag;
      if (/^(?:sitting|standing|lying|walking|running)$/.test(name) || GAZE.test(name) || KINDS.some((kind) => kind.test(name))) return false;
      return (isAction(name) || isFace(name) || SHY.test(name) || /^\w+ing\b/.test(name)) && has(did.mine, name) && !has(did.theirs, name);
    };
  };
  const notTheirs = (owners, unseen, list) => {
    // Goes by the tag it ends up as, so neckties or a tie count as a necktie.
    const kindFor = (tag) => KINDS.find((kind) => kind.test(tag)) || KINDS.find((kind) => kind.test((list && list.exact(tag)) || ''));
    const his = new Set(unseen.map(kindFor).filter(Boolean));
    return (tag, person) => {
      const kind = kindFor(tag);
      if (!kind || owners.hers.has(kind)) return false;
      const { looks = [], clothes = [] } = (person && (castMember(person.name) || {}).set) || {};
      if ([...looks, ...clothes].some((own) => kind.test(own))) return false;
      return owners.mine.has(kind) || his.has(kind);
    };
  };
  // "annie: annoyed" is just annoyed.
  const unlabel = (tags, list) => tags.map((tag) => (list.exact(tag) ? tag : tag.replace(/^[\p{L}][\p{L}'’ -]+:\s*(?=\S)/u, ''))).filter(Boolean);

  // ---- Faces ----
  const FLAT = /\b(?:serious|expressionless|neutral|calm|blank|stoic|deadpan|composed|straight face|no expression)\b/;
  // Thick eyebrows in the lorebook are part of a face, not a mood, so a change of mood can't take them off.
  const fixedLook = (person, tag) => (((castMember(person.name) || {}).set || {}).looks || []).includes(tag);
  const isFace = (tag) => FACE.test(tag) || SOUR.test(tag) || FLAT.test(tag);
  // Which way the head points decides whether there's a face to give an expression to.
  const faceless = (shot) => {
    const all = shot.tags.join(', ');
    if (/\b(?:head|face|eyes) out of frame|\bfaceless|facing away|back of (?:her|his|their|the) head|\blower body\b|back turned/.test(all)) return true;
    if (/\bfrom behind\b/.test(all)) return !/looking back|looking at viewer|looking over (?:own|her|his) shoulder|profile/.test(all);
    return shot.noFace;
  };
  const giveFaces = (answer, drawn, list) => {
    const lively = (tags) => {
      const good = [...new Set(tags.map((tag) => list.exact(tag) || tag))].filter((tag) => isFace(tag) && !FLAT.test(tag) && tag.split(' ').length < 5);
      return good.filter((tag, i) => !SOUR.test(tag) || i === good.findIndex((other) => SOUR.test(other))).slice(0, 2);
    };
    const moodOf = (person) => {
      const mood = answer.moods.find((item) => item.name.toLowerCase() === person.name.toLowerCase() || item.name.split(' ')[0].toLowerCase() === person.name.split(' ')[0].toLowerCase()) || (drawn.length === 1 && answer.moods.length === 1 && answer.moods[0]);
      for (const tags of [mood ? mood.tags : [], person.tags, ...(drawn.length === 1 ? answer.shots.map((shot) => [...shot.tags, ...shot.face]) : [])]) {
        const found = lively(tags);
        if (found.length) return found;
      }
      // "Focused" is a mood, if not a face. With more than one person there, it's better than one made up.
      if (drawn.length > 1 && mood && mood.tags.some((tag) => !FLAT.test(tag))) return [];
      return ['raised eyebrow', 'parted lips'];
    };
    for (const person of drawn) {
      const own = lively(person.tags.filter((tag) => !fixedLook(person, tag)));
      const worded = (tag) => tag.split(' ').length > 4 && !FLAT.test(tag); // a phrase of its own, so it stays
      const mood = own.length || person.tags.some((tag) => isFace(tag) && worded(tag)) ? own : moodOf(person);
      person.tags = [...new Set([...person.tags.filter((tag) => !isFace(tag) || fixedLook(person, tag) || worded(tag) || mood.includes(list.exact(tag) || tag)), ...mood])];
    }
    for (const shot of answer.shots) {
      const own = lively(shot.face);
      const placed = own.length ? [] : lively(shot.tags);
      const hidden = faceless(shot);
      shot.noFace = hidden;
      shot.tags = shot.tags.filter((tag) => !(isFace(tag) && (hidden || (tag.split(' ').length < 5 && !placed.includes(list.exact(tag) || tag)))) && !(hidden && /looking at viewer|\beyes\b|eye contact/.test(tag)));
      if (hidden || drawn.length !== 1 || placed.length) continue;
      // The last part is the phrase that places things, so the face goes before it.
      shot.tags.splice(Math.max(1, shot.tags.length - 1), 0, ...(own.length ? own : moodOf(drawn[0])));
    }
  };
  // In a camera shot the player is out of frame, so the summary can't describe them.
  const withoutViewer = (text) => {
    const lines = text.split(/(?<=[.!?])\s+/);
    const kept = lines.filter((line) => !VIEWER.test(line));
    if (kept.length) return kept.join(' ');
    const [whole] = (lines[0] || '').split(/,|\b(?:across from|opposite|facing|talking to|looking at) (?=(?:an?|the|her|his) )/);
    if (whole.trim().split(' ').length > 5 && !VIEWER.test(whole)) return `${whole.trim()}.`;
    const start = (lines[0] || '').split(/,|\b(?:as|while|and|with)\b/).map((part) => part.trim());
    return start[0] && !VIEWER.test(start[0]) && start[0].split(' ').length > 3 ? `${start[0]}.` : '';
  };
  const checkTags = (tags, list, age) => {
    const group = { tags: [], loose: [], left: [] };
    for (const tag of tags) {
      const found = tag === 'adult' || PEOPLE.test(tag) ? tag : list.exact(tag);
      if (age && AGED.test(tag)) continue;
      if (found) addTag(group, found);
      else if (/^(?:no|not|without)\b/.test(tag) || namesSomeone(tag)) group.left.push(tag);
      else {
        addTag(group, tag);
        const close = list.nearest(tag);
        const near = close || null;
        group.loose.push({ tag, near: GARMENT.test(tag) ? plainGarment(tag, list) || (GARMENT.test(near) && near) : near });
      }
    }
    return group;
  };
  // The lorebook's own tags win over the draft's guesses, unless the draft says
  // "no hair bun" because the scene changes it.
  const COLOURED = /^(?:[a-z-]+ )+(hair|eyes)$/;
  const HUE = /\b(?:black|white|gr[ae]y|silver|blue|aqua|red|orange|pink|purple|green|brown|blonde|yellow|ginger|auburn|chestnut|hazel)\b/;
  // The story's own mentions of clothes, oldest first, so one from far back isn't missed.
  const WORN = /\b(?:(?<=\b(?:my|his|her|your|the|a|and|black|red|blue|silk|loose) )(?:bow ?)?tie|necktie|waistcoat|(?:mini|sun)?dress|dressed|gown|suit|tuxedo|dinner jacket|(?:rain|over)?coat|jacket|cardigan|sweater|jumper|hoodie|shirt|blouse|skirt|trousers|pants|jeans|shorts|uniform|pyjamas|pajamas|nightgown|nightie|night-?dress|swimming costume|undress(?:es|ed|ing)?|dressing gown|bathrobe|robe|towel|swimsuit|bikini|tights|stockings|heels?|boots?|shoes?|barefoot|sleeves?|hem|zip|buttons?|unbutton\w*|unzip\w*|undone|undid|untuck\w*|loosen\w*|torn|tore|ripp(?:ed|ing)|rips|soaked|stained|muddy|hiked|rucked|bunched|rumpled|ridden up|rid(?:es|ing) up|rolled up|(?:around|above) (?:my|her|his|the) (?:waist|hips|knees|ankles)|gloves|scarf|hat|wearing|changed (?:into|out)|(?:puts?|putting|pull(?:s|ed|ing)?|slip(?:s|ped|ping)?|shrug(?:s|ged|ging)?|takes?|took|taking|kick(?:s|ed|ing)?|peel(?:s|ed|ing)?|step(?:s|ped|ping)?) (?:on|off|down|out of))\b/gi;
  // Each snippet says whose turn it came from, or "my tie" could be anyone's.
  const clothesMentions = (text) => {
    const turn = `(${meBox.value.trim() || 'Player'}'s turn)`;
    const roleplay = text.includes(turn);
    const found = [];
    let end = 0;
    for (const match of text.matchAll(WORN)) {
      if (match.index < end) continue;
      const from = Math.max(end, match.index - 90, text.lastIndexOf('\n', match.index) + 1);
      const stop = text.indexOf('\n', match.index);
      end = Math.min(stop < 0 ? text.length : stop, match.index + match[0].length + 70);
      const mine = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index).startsWith(turn);
      const said = text.slice(from, end).split(turn).join(' ').replace(/\s+/g, ' ').trim();
      found.push(roleplay ? `[${mine ? `${turn.slice(1, -1)}, I = ${turn.slice(1, -8)}` : 'reply, I = the other character'}] ${said}` : said);
    }
    return found.slice(-30);
  };
  // Garment words anywhere in a phrase, such as dress with open back.
  const CLOTHING = /\b(?:(?:rain|over)?coat|jacket|blazer|cardigan|sweater|hoodie|turtleneck|shirt|blouse|top|vest|suit|tuxedo|(?:mini|sun)?dress|gown|robe|nightgown|jumpsuit|kimono|skirt|pants|trousers|jeans|shorts|uniform|armou?r|cloak|cape|tunic|overalls|pyjamas|pajamas|nightgown|swimsuit|bikini|leotard|sportswear)s?\b/;
  // The Outfit line decides the clothes. Without this, everyday clothes from the
  // lorebook end up on someone who's dressed for a ball.
  const KINDS = ['(?:rain|over)?coat', 'jacket|blazer', 'cardigan|sweater|jumper|pullover|hoodie|turtleneck', 'shirt|blouse|top', 'dress|gown|minidress|sundress', 'skirt|miniskirt',
    'pants|trousers|slacks|chinos|jeans|shorts', 'heels?|shoes?|boots?|footwear|sandals?|sneakers|loafers|pumps|slippers|flats|mules|clogs', 'gloves?', 'scarf', 'hat|cap|beret|beanie|fedora', 'tie|necktie|bow ?tie', 'vest|waistcoat', 'tights|pantyhose|stockings|thighhighs', 'socks?', 'robe|bathrobe', 'pajamas|nightgown', 'swimsuit|bikini|wetsuit', 'suit|tuxedo', 'leotard|jumpsuit|overalls|kimono|sportswear|scrubs|uniform']
    .map((words) => new RegExp(`\\b(?:${words})$`));
  const kindOf = (tag) => KINDS.find((kind) => kind.test(tag)) || { test: (other) => other === tag };
  const COVERS = /\b(?:(?:rain|over)?coat|cardigan|sweater|jumper|hoodie|turtleneck|shirt|t-shirt|blouse|top|(?:mini|sun)?dress|gown|robe|bathrobe|nightgown|jumpsuit|suit|tuxedo|uniform|kimono|pyjamas|pajamas|swimsuit|sportswear|jacket|towel|blanket|sheet)s?$/;
  // Outer layers and scuffs only, for anyone who isn't clearly grown up.
  const MILD = /\b(?:coat|jacket|scarf|hat|gloves?|sleeves?|shoes?|boots?|footwear|socks?|barefoot|dirty|muddy|stained|rumpled|wrinkled)\b/;
  // The image model knows tags, not descriptions. "Ribbed red polo-neck dress" means nothing to it, while
  // red dress, ribbed dress and turtleneck dress do. So any garment in plain English is matched against
  // the built-in tag list one word at a time.
  const SAME_AS = [
    [/\b(?:polo|roll|turtle)[ -]?neck(?:ed)?\b(?! shirt)/g, 'turtleneck'], [/\b(?:jumper|pullover)\b/g, 'sweater'], [/\b(?:trousers|slacks|chinos)\b/g, 'pants'],
    [/\b(?:button[ -]?downs?|button-ups?)\b(?! (?:shirt|collar|coat|dress|skirt|vest|cardigan|jacket|my|his|her|the))/g, 'shirt'], [/\btrainers\b/g, 'sneakers'], [/\btights\b/g, 'pantyhose'], [/\bwaistcoat\b/g, 'vest'], [/\bdressing gown\b/g, 'bathrobe'], [/(?<!cable[ -])\bknit(?:ted)?\b(?! (?:hat|cap))/g, 'ribbed'], [/\barmou?r\b/g, 'armor'], [/\bdungarees\b/g, 'overalls'],
    [/\b(?:pyjamas?|pajama|jim-?jams|pjs)\b/g, 'pajamas'], [/\b(?:nightie|night-?dress|night-?shirt)\b/g, 'nightgown'], [/\b(?:swimming costume|bathing (?:suit|costume)|swimming cozzie)\b/g, 'swimsuit'], [/\btracksuit\b/g, 'track suit'], [/\bboiler ?suit\b/g, 'jumpsuit'],
    [/\bplimsolls\b/g, 'sneakers'], [/\b(?:wellies|wellington boots|wellingtons)\b/g, 'rubber boots'], [/\bcourt shoes\b/g, 'pumps'], [/\b(?:mackintosh|cagoule|anorak)\b/g, 'raincoat'], [/\b(?:bobble|woolly) hat\b/g, 'beanie'], [/\btrilby\b/g, 'fedora'], [/\bcard(?:ie|y)\b/g, 'cardigan'], [/\bhousecoat\b/g, 'bathrobe'], [/\bknickers\b/g, 'panties'],
    [/\bfloor-length\b/g, 'long'], [/\b(?:strapped|strappy) dress\b/g, 'spaghetti strap dress'], [/\bspectacles\b/g, 'glasses'],
  ];
  const HEAD = /(?:(?:rain|over)?coat|jacket|blazer|cardigan|sweater|hoodie|turtleneck|shirt|blouse|top|vest|suit|pajamas|dress|gown|robe|nightgown|jumpsuit|kimono|skirt|pants|jeans|shorts|uniform|armor|overalls|swimsuit|bikini|boots|shoes|heels|sandals|sneakers|gloves|scarf|hat|cap|necktie|bowtie|belt|cloak|cape|pantyhose|thighhighs|socks|earrings|necklace)$/;
  const PASSING = /^(?:wet|dirty|muddy|stained|bloody|bloodstained|torn|ripped|open|unbuttoned|unzipped|wrinkled|rumpled|old|new|own|other|same|adjusting|holding|lifted|removed|undone)$/;
  const plainWords = (tag) => COLOURS.reduce((text, [from, to]) => text.replace(from, to), SAME_AS.reduce((text, [from, to]) => text.replace(from, to), tag.toLowerCase()));
  const EXTRAS = 'footwear|boots|shoes|heels|gloves|scarf|hat|socks|pantyhose|thighhighs';
  const splitGarment = (tag, list) => {
    const known = list.exact(tag);
    // "Black footwear gloves" is a comma short: two things, not one.
    const two = !known && plainWords(tag).match(new RegExp(`^(?:(\\w+) )?(${EXTRAS}) (${EXTRAS})$`));
    if (two) return { tags: [two[2], two[3]].map((word) => (two[1] && list.exact(`${two[1]} ${word}`)) || word), left: [] };
    if (known || !HEAD.test(plainWords(tag)) || namesSomeone(tag)) return { tags: [known || tag], left: [] };
    const words = plainWords(tag).split(' ');
    const head = words.pop();
    if (list.exact([...words, head].join(' '))) return { tags: [list.exact([...words, head].join(' '))], left: [] };
    const found = [];
    const left = [];
    for (let i = 0; i < words.length; i += 1) {
      const pair = i + 1 < words.length && !PASSING.test(words[i]) && list.exact(`${words[i]} ${words[i + 1]} ${head}`);
      const one = pair || list.exact(`${words[i]} ${head}`) || (PLAINER[head] && list.exact(`${words[i]} ${PLAINER[head]}`)) || (words[i].includes('-') && list.exact(words[i].replace(/-/g, ' ')));
      if (one) { found.push(one); if (pair) i += 1; } else left.push(words[i]);
    }
    if (found.length && head === 'heels') found.push('high heels');
    return { tags: found.length ? found : [tag], left: found.length ? left : [] };
  };
  // Where the exact garment has no tag in that colour, its nearest plain one does.
  const PLAINER = { gown: 'dress', top: 'shirt', blouse: 'shirt', heels: 'footwear', shoes: 'footwear' };
  const KNITTED = /^(?:ribbed|turtleneck) dress$/;
  const plainOutfit = (tags) => {
    const list = loadTagList();
    const out = tags.flatMap((tag) => {
      const { tags: found, left } = splitGarment(tag, list);
      // A word with no tag of its own still means something in plain English.
      const rest = left.filter((word) => !/^(?:a|an|the|with|and|in|of|very|rather)$/.test(word));
      return rest.length ? [...found, `${rest.join(' ')} ${plainWords(tag).split(' ').pop()}`] : found;
    });
    if (out.some((tag) => KNITTED.test(tag)) && !out.some((tag) => /\b(?:silk|satin|latex|leather|lace|velvet|sleeveless|strapless)\b/.test(tag))) out.push('sweater dress'); // which brings sleeves with it
    return [...new Set(out)].filter((tag, i, all) => !new RegExp(`^(?:${EXTRAS})$`).test(tag) || !all.some((own) => own.endsWith(` ${tag}`) || (tag === 'footwear' && own !== tag && /(?:boots|shoes|heels|sneakers|sandals)$/.test(own))));
  };
  // "Red dress" alone loses the cut, so the story's own words for that same garment fill it in.
  const COLOUR_WORD = /^(?:black|white|grey|blue|red|green|brown|yellow|pink|purple|orange|beige)$/;
  const fromStory = (tags, name) => {
    const list = loadTagList();
    const out = plainOutfit(tags);
    const mine = isMe(name);
    const lines = storyNow().split('\n').filter((line) => /^\s*~/.test(line) === mine).map((line) => plainWords(line.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ')));
    for (const tag of [...out]) {
      const [, colour, head] = tag.match(/^(\w+) (\w+)$/) || [];
      if (!head || !COLOUR_WORD.test(colour) || !BODY.test(head) || out.some((other) => other !== tag && other.endsWith(` ${head}`))) continue;
      const said = lines.flatMap((line) => [...line.matchAll(new RegExp(`((?:[a-z-]+,? ){1,5})${head}\\b`, 'g'))].map((found) => found[1].replace(/,/g, '').split(/\b(?:a|an|the|my|her|his|your|and|in|with|of|this|that)\b/).pop().trim().split(' ')))
        .filter((words) => words.length > 1 && words.includes(colour)).pop();
      if (said) out.push(...splitGarment([...said.filter((word) => !PASSING.test(word)), head].join(' '), list).tags.filter((other) => !out.includes(other) && other.endsWith(` ${head}`)));
    }
    return plainOutfit(out);
  };
  // ---- Opposites ----
  // NovelAI tends to draw the usual version of a thing: sleeves on knitwear, silver on earrings. So when
  // somebody has one of these, the others in its row are kept out of their box.
  const OPPOSITES = [
    [[/^(?:sleeveless|strapless)\b|^bare arms$/, 'sleeveless'], [/^(?:short sleeves|t-shirt)$/, 'short sleeves'], [/^(?:long sleeves|sleeves past \w+)$/, 'long sleeves']],
    [[/^turtleneck\b|\bturtleneck$/, 'turtleneck'], [/^collared\b/, 'collared dress'], [/^halter/, 'halterneck'], [/^off[ -]shoulder\b/, 'off shoulder'], [/^plunging neckline$/, 'plunging neckline']],
    [[/^(?:short dress|minidress|sweater dress)$/, 'short dress'], [/^(?:long dress|evening gown)$/, 'long dress']],
    [[/^(?:miniskirt|short skirt)$/, 'miniskirt'], [/^long skirt$/, 'long skirt']],
    [[/^gold earrings$/, 'gold earrings'], [/^silver earrings$/, 'silver earrings']],
  ];
  const OVER = /\b(?:(?:rain|over)?coat|jacket|blazer|cardigan|hoodie|robe|cloak|cape|shawl)$/;
  const oppositesOf = (tags) => OPPOSITES.flatMap((row, i) => {
    const has = row.filter(([test]) => tags.some((tag) => test.test(tag)));
    if (has.length !== 1 || (i < 2 && tags.some((tag) => OVER.test(tag)))) return []; // under a coat, the cut isn't seen
    return row.filter((item) => item !== has[0]).map(([, word]) => word);
  });
  // The first few words count for most, so the cut of the main garment goes straight after it, along with what that
  // cut leaves on show. Said last, NovelAI reads "red dress, ribbed dress" and draws the usual one.
  const ON_SHOW = [[/^(?:sleeveless|strapless)\b/, ['bare shoulders', 'bare arms']], [/^off[ -]shoulder\b/, ['bare shoulders']], [/^(?:backless|back cutout)\b/, ['bare back']], [/^crop top$|^cropped\b/, ['midriff']]];
  const SLEEVED = /\b(?:(?:rain|over)?coat|jacket|blazer|cardigan|hoodie|robe)$/;
  const CUT_OFF = /^(?:sleeveless|strapless|halter|off[ -]shoulder)\b|^bare (?:shoulders|arms)$|^short sleeves$/;
  const HEAD_COVER = /^hood up$|\b(?:headscarf|hijab|helmet|balaclava)$/;
  const headCovered = (person) => !person.shadow && person.tags.some((tag) => HEAD_COVER.test(tag) && !/^(?:unworn|holding|carrying)\b/.test(tag));
  // Pushed up, pulled down, slipping off or on bare skin that shows, it isn't covering anything.
  const NOT_COVERING = /\b(?:cloth(?:es|ing)|hoodie|coat|jacket|blazer|cardigan|robe|shirt|top|sweater|dress|skirt) (?:lift(?:ed)?|pull(?:ed)?|down|aside|slip\w*|tug)\b|\b(?:off[ -]shoulders?|undressing|nude|naked|topless|breasts? out|bare breasts?|cleavage|nipples|underwear|panties|bra|see-through)\b/;
  const overOf = (person) => person.tags.some((tag) => NOT_COVERING.test(tag) && !/\bhair\b|^look/.test(tag) && !((castMember(person.name) || {}).set || { looks: [] }).looks.includes(tag)) ? undefined : person.tags.find((tag) => SLEEVED.test(tag) && !/^(?:sleeveless|unworn|holding|carrying|open)\b/.test(tag));
  // Pulled on over the head, or done up, it hides the front as well. Otherwise it hangs open and shows what's under it.
  const DONE_UP = /\bhoodie$|^(?:buttoned|zipped|closed|belted|done-up)\b/;
  const closedOver = (person) => { const over = overOf(person); return !!over && [over, ...person.tags.filter((tag) => /^(?:buttoned|zipped|closed|belted|done-up)\b/.test(tag))].some((tag) => DONE_UP.test(tag)) && !person.tags.some((tag) => /^(?:open|unzipped|unbuttoned) |\bopen$/.test(tag)) ? over : ''; };
  const HIDDEN = '(?:hidden|hid|concealed|covered|out of sight|tucked)';
  const storyHides = (noun) => {
    const last = storyNow().replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ').split(/(?<=[.!?])\s+|\n+/).filter((line) => new RegExp(`\\b${asPattern(noun)}\\b`, 'i').test(line) && new RegExp(`\\b(?:${HIDDEN}|show(?:s|ed|ing)?|visible|dr[ae]w)\\b`, 'i').test(line)).pop() || '';
    return new RegExp(`\\b${asPattern(noun)}\\b[^.!?,]{0,40}\\b${HIDDEN}\\b`, 'i').test(last);
  };
  // Worn, but nobody could see it. It stays in the saved outfit for when the coat comes off.
  const underneath = (person) => {
    const over = overOf(person);
    if (!over) return () => false;
    const closed = closedOver(person);
    return (tag) => tag !== over && !SLEEVED.test(tag) && (CUT_OFF.test(tag)
      || (closed && /\bholster$|\b(?:neck)?tie$|^turtleneck|\bneckline$|^collared\b/.test(tag))
      || (/\bholster$/.test(tag) && storyHides('holster')));
  };
  // The clothes a closed layer covers are said quietly, and a plain sentence says how they're worn.
  const below = (person) => (person.shadow || !closedOver(person) ? () => false : (tag) => BODY.test(tag) && tag !== closedOver(person));
  const closedNote = (person) => {
    const over = !person.shadow && closedOver(person);
    if (!over) return '';
    const long = person.tags.find((tag) => /\b(?:dress|gown|skirt|sundress|minidress|miniskirt)$/.test(tag) && !underneath(person)(tag));
    return `The ${over} is closed at the front${long ? ` and covers the ${long}, with only the hem showing below it` : ' and covers everything under it'}`;
  };
  const HAIR_SHAPE = /^(?:(?:very |absurdly )?long|big|flowing|messy|curly|wavy|straight) hair$/;
  const cutFirst = (clothes, person) => {
    const over = overOf(person);
    if (over && !person.shadow) {
      const bare = person.tags.some((tag) => CUT_OFF.test(tag) && !/^short/.test(tag));
      const under = underneath(person);
      const seen = clothes.filter((tag) => !under(tag) && tag !== over);
      const sleeves = bare && !clothes.some((tag) => /\bsleeves\b/.test(tag)) ? ['long sleeves'] : [];
      return closedOver(person) || bare ? [...(clothes.includes(over) ? [over] : []), ...sleeves, ...seen] : clothes.filter((tag) => !under(tag));
    }
    const main = clothes.find((tag) => BODY.test(tag));
    if (clothes.some((tag) => /\b(?:coat|jacket|blazer|cardigan|hoodie|robe)$/.test(tag))) return clothes.filter((tag) => !/^bare (?:shoulders|arms)$/.test(tag)); // under a coat, neither is seen
    if (!main || clothes.some((tag) => OVER.test(tag))) return clothes;
    const cut = OPPOSITES.flatMap((row) => clothes.filter((tag) => tag !== main && tag !== 'sweater dress' && !/^bare /.test(tag) && row.some(([test]) => test.test(tag))));
    const shows = isYoung(person) ? [] : ON_SHOW.filter(([test]) => clothes.some((tag) => test.test(tag))).flatMap(([, tags]) => tags)
      .filter((tag) => !(tag === 'bare arms' && clothes.some((own) => /\bsleeves\b|^elbow gloves$/.test(own))));
    if (!cut.length && !shows.length) return clothes;
    const [first, ...others] = [...new Set(cut)];
    const rest = clothes.filter((tag) => tag !== 'sweater dress' || !shows.includes('bare arms')); // that one brings sleeves with it, so it goes last
    return [...new Set([main, first, ...shows, ...others, ...rest, ...clothes].filter(Boolean))];
  };
  // An Outfit line in the lorebook is a whole outfit. Once the story names its main garment and one more
  // piece, the rest comes with it, so the story needn't list every detail.
  const wholeOutfit = (tags, name, onlyNew) => {
    const { outfits = [] } = (castMember(name) || {}).set || {};
    for (const whole of outfits.map(plainOutfit)) {
      const main = whole[0]; // the main garment comes first
      if (!main || !tags.includes(main) || (tags.length > 1 && tags.filter((tag) => whole.includes(tag)).length < 2)) continue;
      const cut = whole.filter((tag) => tag !== main && kindOf(main).test(tag));
      if (onlyNew && cut.length && cut.every((tag) => tags.includes(tag))) return tags; // filled before, and anything missing since came off
      // The draft's guess loses to the lorebook when they can't both be true, unless the story says so.
      const against = oppositesOf(whole.filter((tag) => !OVER.test(tag)));
      const clash = (tag) => !whole.includes(tag) && against.some((word) => word === tag || OPPOSITES.some((row) => row.some(([test, name2]) => name2 === word && test.test(tag))));
      const told = (tag) => new RegExp(`\\b${asPattern(tag)}\\b`, 'i').test(storyNow().replace(/-/g, ' '));
      const real = tags.filter((tag) => !clash(tag) || told(tag));
      const changed = oppositesOf(real.filter((tag) => clash(tag)));
      const rest = whole.filter((tag) => !real.includes(tag) && !OPPOSITES.some((row) => row.some(([test, word]) => changed.includes(word) && test.test(tag)))
        && (kindOf(tag) === kindOf(main) || !real.some((own) => !whole.includes(own) && kindOf(tag).test(own))));
      return [...real, ...rest];
    }
    return tags;
  };
  // ---- A saved outfit stays on until the story changes it ----
  const BODY = /\b(?:cardigan|sweater|jumper|pullover|hoodie|turtleneck|shirt|t-shirt|blouse|top|(?:mini|sun)?dress|gown|(?:mini)?skirt|pants|trousers|slacks|chinos|jeans|shorts|robe|bathrobe|nightgown|jumpsuit|suit|tuxedo|uniform|kimono|pyjamas|pajamas|nightgown|swimsuit|bikini|sportswear|towel)s?$/;
  const OUTER = /\b(?:(?:rain|over)?coat|jacket|blazer|scarf|hat|gloves?)$/;
  const NEW_CLOTHES = /\b(?:g[eo]t(?:s|ting)? (?:changed|dressed)|chang(?:e|es|ed|ing) (?:into|out of|(?:my|her|his) clothes)|(?:put|pull|slip|throw)\w* (?:on|into) (?:[\w'’]+ ){0,3}?clothes)\b/i;
  // Wanting to get changed, or not having done it yet, isn't getting changed.
  const NOT_YET = /\b(?:want\w*|wish\w*|need\w*|should|could|would|will|shall|might|must|(?:have|has|had|ought|going|about|time|like|love|rather|waiting|longing) to|['’]d (?:like|love|rather)|['’]ll|before|until|if|once|when|not|never|without|instead of|n['’]t)\b/i;
  const happens = (sentence, test) => {
    const at = sentence.search(test);
    // "I couldn't sleep, so I put it on" is done. Only what's said in the same breath counts against it.
    return at >= 0 && !NOT_YET.test(sentence.slice(Math.max(0, at - 40), at).split(/,\s*(?:so|but|then|and then)\b/).pop());
  };
  const PUT_ON = /\b(?:(?:put|pull|slip|shrug|throw|tug)\w* (?:[\w'’]+ ){0,4}?(?:on|into)|wears?|wearing|wore|dressed in)\b/i;
  // "Pulls a jumper on" names it before the on. "Pulls on a jumper" and "slips into a gown" name it after.
  const putOn = (sentence) => {
    const [found] = sentence.match(PUT_ON);
    const after = sentence.slice(sentence.search(PUT_ON) + found.length);
    if (/ on$/i.test(found) && found.split(' ').length > 2 && /^ (?:it|them|top|the|an?|one|this|that|his|her|my|our|their)\b/i.test(after)) return ''; // on a chair, not on her
    return (/ on$/i.test(found) && found.split(' ').length > 2 ? found : after.slice(0, 70)).toLowerCase();
  };
  let outfitNote = ''; // why a saved outfit was dropped, for the notes
  // Worn instead of an outfit, not on top of one. Putting any of these on means the rest came off.
  const ONE_PIECE = 'pajamas|nightgown|swimsuit|bikini|wetsuit|leotard|jumpsuit|overalls|kimono|sportswear|scrubs|uniform|suit|tuxedo';
  // The story's British words, as the ones the clothes lists know. Everything else stays as written.
  const asTags = (text) => SAME_AS.reduce((out, [from, to]) => out.replace(new RegExp(from.source, 'gi'), to), text);
  // "I watched him put his coat on" is him putting it on.
  const someoneElse = (sentence, name, kind) => {
    // Only whoever is doing it: "took it from him and pulled it on" is still her.
    const front = sentence.slice(0, Math.max(0, sentence.search(PUT_ON))).replace(/\b(?:from|to|at|with|of|by|for|past|behind|near|beside|against|and) (?:him|[A-Z][a-z]+)\b/g, '').replace(/\bhim\b(?!\s*$)/g, '');
    const names = cast.map((person) => person.name.split(' ')[0]).filter((first) => first.length > 2 && !/^the$/i.test(first)).map(asPattern);
    const who = (front.match(new RegExp(`\\b(?:[Ii]|[Ss]?[Hh]e|him${names.length ? `|${names.join('|')}` : ''})\\b`, 'g')) || []).pop();
    if (!who || who === 'I' || who === name.split(' ')[0]) return false;
    return /^(?:he|him)$/i.test(who) ? kind === 'girl' : /^she$/i.test(who) ? kind === 'boy' : who !== 'i';
  };
  // In a reply, "I" is the one those lines never name.
  const tells = (name) => {
    const text = storyNow().split('\n').filter((line) => !/^\s*~/.test(line)).join('\n').replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ');
    const named = (who) => (text.match(new RegExp(`\\b${asPattern(who.split(' ')[0])}\\b`, 'gi')) || []).length;
    return cast.filter((other) => other.on && !isMe(other.name) && other.name !== name).every((other) => named(other.name) >= named(name));
  };
  // ---- Clothes only come off, or ride up, when the story says so ----
  const BARES = /\b(?:undress\w*|strip(?:s|ped|ping)?|naked|nude|topless|shirtless|bare-?chested|half-?naked|disrob\w*|skinny-?dip\w*|nothing (?:but|on)|no (?:clothes|shirt|top|trousers|pants)|without (?:a |any |my |his |her )?(?:clothes|shirt|top|trousers|pants)|in (?:my|his|her|just|only)(?: \w+)? (?:underwear|boxers|trunks|briefs|bra|pants and bra)|chang\w* (?:clothes|into|out of)|g[eo]t(?:s|ting)? changed|bare (?:chest|back|breasts?|torso|skin))\b/i;
  const LOOSENS = /\b(?:off|t[ao]k\w*|took|pull\w*|peel\w*|slip\w*|slid\w*|shrug\w*|kick\w*|tug\w*|yank\w*|rip\w*|t[eo]ar\w*|tore|torn|unbutton\w*|unzip\w*|unhook\w*|und(?:o|id|oes|one|oing)|unclasp\w*|unlac\w*|unbuckl\w*|unt(?:ie|ied|ying|uck)\w*|unfasten\w*|remov\w*|shed|discard\w*|drop\w*|fell|fall\w*|hung|hang\w*|drap\w*|los[et]\w*|wriggl\w*|toss\w*|thr[eo]w\w*|push\w*|shov\w*|hik\w*|rid(?:e|es|ing)|rode|ruck\w*|bunch\w*|lift\w*|rais\w*|hitch\w*|gather\w*|open\w*|loos\w*|roll\w*|aside|under|beneath|gone|missing|floor)\b/i;
  const SHEDS_IT = /\b(?:t[ao]k\w*|took|pull\w*|peel\w*|slip\w*|slid\w*|shrug\w*|kick\w*|tug\w*|yank\w*|push\w*|shov\w*|ruck\w*|hitch\w*|ease\w*|let) (?:it|them) (?:\w+ )?(?:off|down|up|over|open|aside|away|fall|drop|slide|slip)\b|\b(?:unbutton\w*|unzip\w*|unhook\w*|und(?:o|id|oes|oing)|unlac\w*|remov\w*|shed|discard\w*|drop\w*|toss\w*|thr[eo]w\w*|hung|hang\w*|lift\w*|rais\w*|hik\w*|rip\w*|tore|loosen\w*) (?:it|them)\b|\b(?:out of|off) (?:it|them)\b|\b(?:it|they) (?:\w+ )?(?:fell|falls?|slid\w*|slip\w*|rode|rides|dropp\w*|came (?:off|undone|open))\b/i;
  const ANY_CLOTHES = /\b(?:clothes|clothing|outfit|garments?|buttons?|zip|zipper|hem)\b/i;
  const sheds = (name, garment) => {
    const mine = isMe(name);
    const kind = ((castMember(name) || {}).set || {}).kind;
    const theirs = new RegExp(`\\b(?:${{ girl: 'she|her|hers', boy: 'he|him|his' }[kind] || 'she|her|he|him|his'}|${asPattern(name.split(' ')[0])})\\b`, 'i');
    const people = new RegExp(`\\b(?:i|me|my|you|your|she|her|he|him|his|we|our|${cast.map((person) => asPattern(person.name.split(' ')[0])).join('|') || 'we'})\\b`, 'i');
    const noun = plainWords(garment).split(' ').pop();
    const sort = KINDS.find((test) => test.test(noun)) || { test: (word) => word === noun };
    const teller = mine || tells(name);
    let ago = 9; // since this garment was mentioned, for "I took it off"
    let shed = false;
    for (const line of storyNow().split('\n')) {
      const his = /^\s*~/.test(line);
      for (const words of line.split(/(?<=[.!?;])\s+/)) {
        const said = asTags(words);
        const named = (said.toLowerCase().match(/[a-z-]+/g) || []).some((word) => sort.test(word));
        ago = named ? 0 : ago + 1;
        if (!theirs.test(said) && !(teller && his === mine && /\b(?:i|me|my|myself|we)\b/i.test(said)) && people.test(said)) continue;
        if (BARES.test(said) || (LOOSENS.test(said) && (named || ANY_CLOTHES.test(said))) || (ago < 3 && SHEDS_IT.test(said))) shed = true;
        // Dressed since, so it's back on.
        else if (/\bg[eo]t(?:s|ting)? dressed\b|\bput\w* (?:my|his|her) clothes (?:back )?on\b/i.test(said) || (named && happens(said, PUT_ON))) shed = false;
      }
    }
    return shed;
  };
  const SHIFTED = /\b(?:hiked|lift(?:ed)?|raised|pulled|rid(?:ing|den)|rucked|bunched|pushed|open|unbuttoned|unzipped|undone|untied|unfastened|slipp(?:ed|ing)|falling|off|down|up|aside|loose(?:ned)?|untucked)\b/i;
  const BARE_TAG = /^(?:shirtless|topless(?: male)?|bare (?:chest|back|torso|pectorals)|no (?:shirt|pants|skirt)|naked|(?:completely |partially )?(?:nude|undressed)|half-?naked|bottomless|(?:male )?nipples|pectorals|abs|unworn (?:shirt|sweater|clothes|pants|skirt|dress))$/;
  // Takes back what the draft undid by itself. Where the story is undressing anyone, or is heading that way, the draft is left alone.
  const keepDressed = (answer, near) => {
    const heated = SEXUAL.test(near) || /\b(?:kiss\w*|caress\w*|strok\w*|breasts?|thighs?|bare skin)\b/i.test(near);
    const isClothing = (words) => CLOTHING.test(words) || KINDS.some((test) => test.test(words));
    const has = (name, test) => [...(load(outfitKey(), {})[name] || []), ...(((castMember(name) || {}).set || {}).clothes || [])].some((tag) => test.test(tag));
    const notes = [];
    const back = new Set();
    for (const person of answer.people) {
      const name = outfitName(person.name);
      const known = castMember(name);
      if (!known || (heated && !isYoung(known)) || washing(name).wet) continue;
      const own = [...((known.set || {}).clothes || []), ...((known.set || {}).looks || [])];
      const set = sameName(answer.states, person.name);
      for (const [garment, state] of set ? [...set.items] : []) {
        if (!isClothing(garment) || (state !== 'off' && (!SHIFTED.test(state) || own.includes(state))) || sheds(name, garment)) continue;
        // "Coat: off" is no change for somebody who hadn't got one on.
        const worn = load(outfitKey(), {})[name] || (known.set || {}).clothes || [];
        if (state === 'off' && !worn.some((tag) => tag === garment || kindOf(garment).test(tag) || kindOf(tag).test(garment))) continue;
        set.items = set.items.filter((item) => item[0] !== garment || item[1] !== state);
        notes.push(`${garment} ${state}`);
        if (state === 'off') { back.add(person); continue; }
        const noun = asPattern(garment.split(' ').pop());
        const stray = (tag) => tag === state || (new RegExp(`\\b${noun}\\b`, 'i').test(tag) && SHIFTED.test(tag) && !own.includes(tag));
        for (const group of [person, answer, ...answer.shots]) group.tags = group.tags.filter((tag) => !stray(tag));
        answer.summary = answer.summary.replace(new RegExp(`,? with (?:her|his|a|the) (?:[\\w-]+ ){0,3}?${noun} (?:[\\w-]+ ){0,2}?(?:hiked|pulled|pushed|lifted|riding|rucked|bunched|open|undone|unbuttoned)(?: up| down| open)?\\b`, 'gi'), '');
      }
      // Shirtless without even a State line to say so.
      const word = person.tags.includes('girl') ? 'woman' : person.tags.includes('boy') ? 'man' : '';
      const said = person.tags.some((tag) => BARE_TAG.test(tag)) || (word && answer.people.filter((other) => other.tags.includes(word === 'man' ? 'boy' : 'girl')).length === 1 && new RegExp(`\\b(?:shirtless|topless|bare-?chested|naked|nude) (?:\\w+ )?${word}\\b`, 'i').test(answer.summary));
      const undressed = ((sameName(answer.outfits, person.name) || {}).tags || []).some((tag) => /\b(?:swimsuit|bikini|swim trunks|trunks|boxers|briefs|underwear|towel)$/.test(tag));
      if (said && !undressed && has(name, COVERS) && !own.some((tag) => BARE_TAG.test(tag)) && !['shirt', 'sweater', 'dress', 'coat'].some((garment) => sheds(name, garment))) back.add(person);
    }
    if (back.size) {
      for (const person of back) person.tags = person.tags.filter((tag) => !BARE_TAG.test(tag));
      const me = castMember(meBox.value.trim());
      const others = [...answer.people.filter((person) => !back.has(person)), ...(me && !answer.people.some((person) => isMe(person.name)) && answer.unseen.some((tag) => BARE_TAG.test(tag) || /^(?:trunks|boxers)$/.test(tag)) ? [{ tags: ['shirtless'] }] : [])];
      if (!others.some((person) => person.tags.some((tag) => BARE_TAG.test(tag)) || ((sameName(answer.states, person.name || '') || {}).items || []).some(([, state]) => state === 'off'))) {
        for (const group of [answer, ...answer.shots]) group.tags = group.tags.filter((tag) => !BARE_TAG.test(tag));
        const BARE_WORD = '(?:shirtless|topless|bare-?chested|half-?naked|naked|nude)';
        for (const key of ['summary', 'now']) answer[key] = answer[key].replace(new RegExp(`\\b(an? )${BARE_WORD},? (?=\\w)`, 'gi'), (all, a) => `${a[0]} `).replace(new RegExp(`\\b${BARE_WORD},? (?=(?:\\w+ ){0,2}(?:man|woman)\\b)`, 'gi'), '').replace(new RegExp(`(?:,| and| is)* ${BARE_WORD}\\b(?=[,.;]| and)`, 'gi'), '');
      }
    }
    return notes.length ? `\nKept as it was, because the story doesn't say it changed: ${notes.join(', ').replace(/ off\b/g, ' (off)')}` : '';
  };
  // Before 0.7.63 a draft could take a garment off for good. Each story is put right once, from the outfits saved with its last pictures.
  const mendOutfits = () => {
    const key = `mended:${storyKey()}`;
    if (!storyNow().trim() || GM_getValue(key, false)) return;
    const saved = load(outfitKey(), {});
    if (!Object.keys(saved).length || !cast.length) return;
    const past = GM_getValue(pastKey(), []);
    for (const name of Object.keys(saved)) {
      const known = castMember(name);
      if (!known || (past[0] || {}).byHand) continue;
      const book = (known.set || {}).clothes || [];
      const wears = (list, tag) => list.some((own) => own === tag || kindOf(own).test(tag) || kindOf(tag).test(own));
      let now = saved[name];
      const lost = (from) => from.filter((tag) => BODY.test(tag) && !FOR_A_WHILE.test(tag) && !wears(now, tag) && !sheds(name, tag));
      // One top and one bottom: a skirt isn't owed to somebody who has put on pants since.
      const LOWER = /\b(?:skirt|miniskirt|pants|trousers|jeans|shorts|slacks)$/;
      const WHOLE_BODY = new RegExp(`\\b(?:dress|gown|${ONE_PIECE})$`);
      const fits = (tag) => !now.some((own) => WHOLE_BODY.test(own)) && !(LOWER.test(tag) && now.some((own) => LOWER.test(own)));
      for (const item of past) {
        const [before, after] = [(item.before || {})[name] || [], (item.clothes || {})[name] || []];
        if (item.byHand) break;
        if (!after.length || !before.length || !after.every((tag) => before.includes(tag))) { if (before.length && after.length) break; continue; }
        const owed = lost(before).filter(fits);
        if (owed.length) { now = before.filter((tag) => now.includes(tag) || owed.includes(tag)); break; }
      }
      if (now === saved[name] && now.every((tag) => book.includes(tag))) {
        const owed = lost(book).filter(fits);
        if (owed.length) now = book.filter((tag) => now.includes(tag) || owed.some((own) => own === tag || kindOf(own).test(tag)));
      }
      if (now === saved[name]) continue;
      const was = saved[name].join();
      for (const item of past) for (const part of ['before', 'clothes']) if (((item[part] || {})[name] || []).join() === was) item[part] = { ...item[part], [name]: now };
      saved[name] = now;
    }
    store(outfitKey(), saved);
    GM_setValue(pastKey(), past);
    GM_setValue(key, true);
  };
  const changesIn = (text, name) => {
    const mine = isMe(name);
    const kind = ((castMember(name) || {}).set || {}).kind;
    const theirs = new RegExp(`\\b(?:${{ girl: 'she|her', boy: 'he|his' }[kind] || 'she|her|he|his'}|${asPattern(name.split(' ')[0])})\\b`, 'i');
    const found = { all: false, why: '', kinds: new Set(), nouns: new Set() };
    let named = [];
    let ago = 0; // the clothes mentioned last, for "I took the hoodie and pulled it on"
    for (const line of text.split('\n')) {
      const his = /^\s*~/.test(line);
      for (const words of line.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ').split(/[.!?]+/)) {
        const sentence = asTags(words);
        const spoken = sentence.toLowerCase().match(/[a-z-]+/g) || [];
        const clothes = spoken.filter((word) => KINDS.some((kind) => kind.test(word)));
        const earlier = named;
        ago += 1;
        if (clothes.length) { named = clothes; ago = 0; } else if (ago > 2) named = [];
        if (!theirs.test(sentence) && (his !== mine || !/\b(?:i|my)\b/i.test(sentence) || (!mine && !tells(name)))) continue;
        if (happens(sentence, NEW_CLOTHES)) { found.all = true; found.instead = ''; found.why = sentence.trim(); }
        if (happens(sentence, PUT_ON) && !/\bback on\b/i.test(sentence) && !someoneElse(sentence, name, kind)) {
          const on = putOn(sentence).replace(/\bover (?:my|her|his|the) .*$/, '');
          const instead = on.match(new RegExp(`\\b(?:${ONE_PIECE})\\b(?!['’]|[ -](?:jacket|coat|top|bottoms|trousers|pants|shirt|skirt|hat|cap|tie|bag|case))`));
          if (instead) { found.all = true; found.instead = instead[0]; found.swapped = true; found.why = sentence.trim(); }
          const garments = (words) => words.match(/[a-z-]+/g)?.filter((word) => KINDS.some((kind) => kind.test(word))) || [];
          const itself = garments(on);
          const before = garments(sentence.toLowerCase().slice(0, sentence.search(PUT_ON)));
          const put = itself.length || !/\b(?:put|pull|slip|shrug|throw|threw|tug)\w* (?:it|them) on\b/i.test(sentence) ? itself : (before.length ? before : earlier).slice(-1);
          if (put.some((word) => BODY.test(word) && !OVER.test(word) && !new RegExp(`^(?:${ONE_PIECE})$`).test(word))) found.instead = ''; // dressed again
          for (const word of put) { found.nouns.add(word); for (const kind of KINDS) if (kind.test(word)) found.kinds.add(kind); }
        }
      }
    }
    return found;
  };
  // ---- In the shower or the bath ----
  // Clothes, glasses and jewelry are off from getting in until they're dressed, or until they've gone somewhere else.
  const GETS_WET = /\b(?:g[eo]t(?:s|ting)?|step\w*|climb\w*|slip\w*|slid\w*|sank|sink\w*|stood|stand\w*|duck\w*|soak\w*|lay|lie|lies|lying) (?:back |down |my\w+ |her\w+ |him\w+ )?(?:in(?:to)?|under) the (?:hot |warm |cold |running )?(?:shower|bath|bathtub|tub|water|spray)\b(?!room)|\b(?:ha(?:d|ve|s|ving)|t[ao]k(?:e|es|ing)|took) a (?:\w+ )?(?:shower|bath)\b(?!room)|\bshower(?:ed|ing)\b|\bscrubbed my\w+/i;
  const GETS_DRY = /\b(?:g[eo]t(?:s|ting)?|step\w*|climb\w*|came|come|comes) out of the (?:shower|bath|bathtub|tub)\b(?!room)|\bturn\w* (?:the (?:water|shower|taps?) off|off the (?:water|shower|taps?))|\b(?:dr(?:y|ied|ies|ying)|towel\w*) (?:my|her|him)\w*/i;
  const MOVES_ON = /\b(?:went|go|goes|came|come|comes|walk\w*|padded|head\w*|hurried|ran|return\w*) (?:\w+ )?(?:(?:in)?to|down|downstairs|up|upstairs|out|back|outside)\b(?! of the (?:shower|bath|bathtub|tub)\b)(?! the (?:shower|bath|bathtub|tub|bathroom)\b)/i;
  const IN_THEM = /\b(?:fully (?:clothed|dressed)|still dressed|in (?:my|her|his) clothes|with (?:my|her|his) clothes on|clothes and all)\b/i;
  const washing = (name, text = storyNow().slice(-6000)) => {
    const mine = isMe(name);
    const kind = ((castMember(name) || {}).set || {}).kind;
    const theirs = new RegExp(`\\b(?:${{ girl: 'she|her', boy: 'he|his' }[kind] || 'she|her|he|his'}|${asPattern(name.split(' ')[0])})\\b`, 'i');
    const garments = (words) => (words.toLowerCase().match(/[a-z-]+/g) || []).filter((word) => KINDS.some((test) => test.test(word)));
    let state = '';
    let ready = []; // the change of clothes they took in with them
    let listing = 0;
    for (const line of text.split('\n')) {
      const his = /^\s*~/.test(line);
      for (const words of line.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ').split(/(?<=[.!?])\s+/)) {
        const said = asTags(words);
        if (NEW_SCENE.test(said) && !/^\W*(?:\w+ ){0,3}(?:minutes?|meanwhile|later)\b/i.test(said) && state) state = 'done';
        listing -= 1;
        if (!theirs.test(said) && (his !== mine || !/\b(?:i|my)\b/i.test(said))) continue;
        if (happens(said, /\b(?:change of|clean|fresh|spare|some) clothes\b|\b(?:something|clothes) to (?:wear|change into)\b/i)) { ready = []; listing = 3; }
        if (listing > 0) ready.push(...garments(said));
        const dressed = happens(said, NEW_CLOTHES) || (happens(said, PUT_ON) && (garments(putOn(said)).length || /\b(?:them|everything) on\b/i.test(said)) && !someoneElse(said, name, kind));
        const steps = [[GETS_WET, 'in'], [GETS_DRY, 'out'], [MOVES_ON, 'done']].map(([test, to]) => {
          const at = said.search(test);
          // "When I was clean I went back" has happened, so only wanting to and not doing it count against going.
          const real = to === 'done' ? !/\b(?:want\w*|would|could|should|might|must|if|going to|not|never|before|until)\b[^,]*$|n['’]t\b[^,]*$/i.test(said.slice(0, Math.max(0, at))) : happens(said, test);
          return { to, at: real ? at : -1 };
        });
        if (dressed) {
          steps.push({ to: 'done', at: Math.max(said.search(NEW_CLOTHES), said.search(PUT_ON)) });
          const named = happens(said, PUT_ON) ? garments(putOn(said)) : [];
          if (state && named.length) ready = named;
        }
        for (const { to, at } of steps.sort((a, b) => a.at - b.at)) {
          if (at < 0) continue;
          if (to === 'in') state = IN_THEM.test(said) || state === 'clothed' ? 'clothed' : 'in';
          else if (state === 'in' || state === 'out') state = to;
          else if (state === 'clothed' && to === 'done') state = '';
        }
      }
    }
    const list = loadTagList();
    return { state, wet: state === 'in' || state === 'out', ready: [...new Set(ready)].map((word) => list.exact(word) || word) };
  };
  // A coat or a hat the story has them take off is off until it has them put one on again.
  const LAYER = /\b(?:(?:rain|over)?coat|jacket|blazer|cardigan|hoodie|cloak|cape|shawl|hat|cap|beanie|scarf|gloves|necktie|tie|bowtie|shoes|boots|footwear|sneakers|heels)$/;
  const TAKES_OFF = /\b(?:(?:t[ao]k(?:e|es|en|ing)|took|pull\w*|slip\w*|shrug\w*|peel\w*|kick\w*|whip\w*) (?:my|his|her) (?:[\w-]+ ){0,3}?[\w-]+ (?:back )?off\b(?! (?:the|a|an|of|his|her|my|its)\b)|(?:t[ao]k(?:e|es|en|ing)|took|pull\w*|slip\w*|shrug\w*|peel\w*|kick\w*|whip\w*) off (?:the|my|his|her)\b|shrug\w* out of (?:my|his|her)\b|remov\w+ (?:my|his|her)\b|hung up (?:my|his|her)\b)/i;
  const tookOff = (name, text) => {
    const mine = isMe(name);
    const kind = ((castMember(name) || {}).set || {}).kind;
    const theirs = new RegExp(`\\b(?:${{ girl: 'she|her', boy: 'he|his' }[kind] || 'she|her|he|his'}|${asPattern(name.split(' ')[0])})\\b`, 'i');
    const off = new Set();
    let named = [];
    let ago = 9;
    for (const line of text.split('\n')) {
      const his = /^\s*~/.test(line);
      const own = his === mine && (mine || tells(name));
      for (const words of line.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ').split(/(?<=[.!?;])\s+/)) {
        const said = asTags(words);
        const kinds = (part) => (part.toLowerCase().match(/[a-z-]+/g) || []).filter((word) => LAYER.test(word)).map((word) => KINDS.find((test) => test.test(word))).filter(Boolean);
        const here = kinds(said);
        if (here.length) { named = here; ago = 0; } else ago += 1;
        if (happens(said, NEW_CLOTHES) && (own ? /\b(?:I|my)\b/i : theirs).test(said)) off.clear();
        if (happens(said, PUT_ON) && (own ? /\b(?:I|my)\b/i.test(said) || theirs.test(said) : theirs.test(said)) && !someoneElse(said, name, kind)) for (const sort of here.length ? here : ago < 3 && /\b(?:it|them)\b/i.test(said) ? named : []) off.delete(sort);
        const at = said.search(TAKES_OFF);
        if (at < 0 || !happens(said, TAKES_OFF)) continue;
        // Only what comes after the verb, each with whoever's it is: "took off the cap and my coat".
        let whose = own ? 'my' : '';
        for (const [word] of said.slice(at, at + 90).split(/[,;]? (?:so|as|while|when|because|but|before|after)\b/)[0].matchAll(/[\w'’-]+/g)) {
          if (/^(?:my|his|her)$/i.test(word)) whose = word.toLowerCase();
          const sort = LAYER.test(asTags(word).toLowerCase()) && KINDS.find((test) => test.test(word.toLowerCase()));
          if (sort && (own ? whose === 'my' : whose !== 'my' && theirs.test(whose) && theirs.test(said.slice(0, at)))) off.add(sort);
        }
      }
    }
    return (tag) => off.size > 0 && LAYER.test(tag) && [...off].some((sort) => sort.test(tag));
  };
  const keepOutfit = (person, outfit, everyday) => {
    const next = nextOutfit(person, outfit, everyday);
    const name = outfitName(person.name);
    const story = storyNow();
    // What he has typed in by hand since then wins.
    const byHand = (GM_getValue(pastKey(), [])[0] || {}).byHand;
    const off = tookOff(name, byHand ? since(load(outfitFromKey(), {})[name], story, '') : story);
    if (!next || !next.tags.some(off)) return next;
    const tags = next.tags.filter((tag) => !off(tag));
    return tags.length ? { ...next, from: next.from === 'everyday' ? 'kept' : next.from, tags } : next;
  };
  const nextOutfit = (person, outfit, everyday) => {
    const name = outfitName(person.name);
    const list = loadTagList();
    const usual = ((castMember(name) || {}).set || {}).clothes || [];
    let kept = load(outfitKey(), {})[name] || [];
    // Before 0.7.32 a guess at the player's clothes was saved as if the story had said it, as a suit and nothing else. Looked at once.
    if (isMe(name) && usual.length && kept.length && kept.every((tag) => /^(?:business )?suit$/.test(tag)) && !load(`suitChecked:${storyKey()}`, false)) {
      const told = plainWords(storyNow());
      kept = kept.filter((tag) => usual.includes(tag) || new RegExp(`\\b${asPattern(plainWords(tag).split(' ').pop().replace(/s$/, '')).replace(/^necktie$/, '(?:neck)?tie')}`, 'i').test(told));
      const all = { ...load(outfitKey(), {}), [name]: kept };
      if (!kept.length) delete all[name];
      store(outfitKey(), all);
      store(`suitChecked:${storyKey()}`, true);
    }
    const real = (kept.length && anotherStory(name, kept) ? [] : kept).filter((tag) => usual.includes(tag) || list.exact(tag) || CLOTHING.test(tag) || KINDS.some((kind) => kind.test(tag)))
      // Older versions saved the muck as well: "dirty top" beside a white shirt. The story says when somebody's filthy.
      .filter((tag, i, all) => usual.includes(tag) || !/^(?:wet|dirty|muddy|stained|soaked) /.test(tag) || !all.some((own) => own !== tag && kindOf(tag).test(own)));
    const { outfits = [] } = (castMember(name) || {}).set || {};
    const guessed = (tag) => tag === 'sweater dress' && real.some((own) => /^(?:sleeveless|strapless)\b/.test(own))
      && ![...usual, ...outfits.flat()].includes(tag) && !/\b(?:sweater|jumper)[ -]dress/i.test(storyNow());
    const saved = wholeOutfit(fromStory(real.filter((tag) => !guessed(tag)), person.name), person.name, true);
    const story = storyNow();
    if (outfit && outfit.from === 'story') {
      const told = plainWords(story);
      const heard = (tag) => !OVER.test(tag) || [...usual, ...outfits.flat(), ...saved].some((own) => own === tag || own.split(' ').pop() === tag.split(' ').pop()) || new RegExp(`\\b${asPattern(plainWords(tag).split(' ').pop())}`, 'i').test(told);
      const kept = outfit.tags.filter(heard);
      if (kept.length < outfit.tags.length) outfit = kept.length ? { ...outfit, tags: wholeOutfit(kept, person.name) } : null;
    }
    if (!saved.length) return outfit;
    const at = load(outfitAtKey(), {})[name];
    const from = load(outfitFromKey(), {})[name];
    let changes = changesIn(since(from, story, !from && at <= story.length ? story.slice(at) : story.slice(-RECENT_CHARS)), name);
    // A change the last picture missed is still a change, unless he has set the clothes by hand since.
    if (!changes.all && !(GM_getValue(pastKey(), [])[0] || {}).byHand) {
      const late = changesIn(story.slice(-RECENT_CHARS), name);
      if (late.instead && !changes.kinds.size && !saved.some((tag) => new RegExp(`\\b(?:${ONE_PIECE})$`).test(tag))) changes = late;
    }
    // Washed since the last picture and out again: whatever they had on before is off, so it's the clothes they took in with them.
    const byHand = (GM_getValue(pastKey(), [])[0] || {}).byHand;
    const lately = since(from, story, story.slice(-RECENT_CHARS));
    let wash = washing(name, lately);
    if (wash.state !== 'done' && !byHand && saved.some((tag) => FOR_A_WHILE.test(tag))) wash = washing(name);
    if (wash.state === 'done') {
      const told = outfit && outfit.from === 'story' && outfit.tags.some((tag) => BODY.test(tag) && !saved.includes(tag) && !saved.some((own) => FOR_A_WHILE.test(own) && kindOf(own).test(tag)));
      const day = load(dayKey(), {})[name];
      outfitNote += `\n${name} has had a wash and dressed again.`;
      if (told) return outfit;
      if (wash.ready.length) return { name: person.name, from: 'story', tags: wash.ready };
      if (day && saved.some((tag) => FOR_A_WHILE.test(tag))) return { name: person.name, from: 'kept', tags: day };
    }
    if (changes.all) { outfitNote += `\n${name}'s saved outfit came off, because the story says: ${changes.why.slice(0, 160)}`;
      const worn = changes.instead && !(outfit && outfit.tags.some((tag) => new RegExp(`\\b(?:${ONE_PIECE})$`).test(tag)));
      const day = load(dayKey(), {})[name];
      if (!changes.instead && day && saved.some((tag) => FOR_A_WHILE.test(tag)) && !(outfit && outfit.from !== 'everyday' && !outfit.tags.some((tag) => FOR_A_WHILE.test(tag)))) return { name: person.name, from: 'kept', tags: day };
      // Into the pajamas and out of them again since the last picture: back in what they had on.
      if (!changes.instead && changes.swapped && !(outfit && outfit.from === 'story') && !saved.some((tag) => FOR_A_WHILE.test(tag))) return { name: person.name, from: 'kept', tags: saved };
      return worn ? { name: person.name, from: 'story', tags: [loadTagList().exact(changes.instead) || changes.instead] } : outfit;
    }
    const drafted = !outfit ? [] : outfit.from === 'everyday' && everyday.length ? [...everyday] : [...outfit.tags];
    // The story says it goes on, and the draft forgot it.
    for (const noun of changes.nouns) {
      const plain = plainWords(noun);
      if (drafted.some((tag) => kindOf(tag).test(plain))) continue;
      const told = [...plainWords(story).matchAll(new RegExp(`\\b(black|white|grey|blue|red|green|brown|yellow|pink|purple|orange|beige) (?:[a-z-]+ )?${asPattern(plain)}\\b`, 'g'))].pop();
      const tag = (told && list.exact(`${told[1]} ${plain}`)) || usual.find((own) => OVER.test(own) && own.endsWith(` ${plain}`)) || list.exact(plain);
      if (tag && OVER.test(tag)) drafted.push(tag);
    }
    const owners = whoWears(storyTurns(false), [person]);
    const hers = isMe(name) ? owners.mine : owners.hers;
    const fresh = drafted.filter((tag) => KINDS.some((kind) => kind.test(tag) && (changes.kinds.has(kind) || (OUTER.test(tag) && hers.has(kind) && !(/jacket|blazer/.test(tag) && saved.some((own) => /(?:suit|tuxedo)$/.test(own)))))) && !saved.includes(tag));
    const newBody = fresh.some((tag) => BODY.test(tag) && !OVER.test(tag));
    // Nothing saved under the coat or hoodie, and the draft knows what's there.
    const under = (tag) => BODY.test(tag) && !OVER.test(tag);
    if (outfit && outfit.from === 'story' && !saved.some(under) && drafted.some(under)) return { name: person.name, from: 'kept', tags: wholeOutfit([...new Set([...drafted, ...saved.filter((tag) => !drafted.some((own) => own !== tag && kindOf(tag).test(own)))])], person.name) };
    const added = fresh.filter((tag) => changes.kinds.has(kindOf(tag)) || !saved.some((own) => kindOf(tag).test(own)));
    const held = saved.filter((tag) => !CHANGED.test(tag) && !(newBody && BODY.test(tag)) && !added.some((item) => kindOf(item).test(tag)));
    return { name: person.name, from: 'kept', tags: [...held, ...added] };
  };
  // Nightwear and swimwear the story gives no color would come out different every time. The story's color comes first,
  // then the one their lorebook clothes are in. It's saved with the outfit, so it stays.
  const inColour = (outfit, person) => {
    if (!outfit || outfit.from === 'everyday') return outfit;
    const list = loadTagList();
    const { clothes = [] } = (castMember(person.name) || {}).set || {};
    const usual = clothes.filter((tag) => BODY.test(tag)).map((tag) => tag.split(' ')[0]).find((word) => COLOUR_WORD.test(word));
    const below = clothes.filter((tag) => /\b(?:skirt|pants|shorts|jeans)$/.test(tag)).map((tag) => tag.split(' ')[0]).find((word) => COLOUR_WORD.test(word));
    const mine = isMe(person.name);
    const told = plainWords(storyNow().split('\n').filter((line) => /^\s*~/.test(line) === mine).join('\n'));
    return { ...outfit, tags: outfit.tags.flatMap((tag) => {
      const legs = /^(?:skirt|pants|shorts|jeans)$/.test(tag);
      if (!legs && !/^(?:pajamas|nightgown|swimsuit|bikini|bathrobe|blouse|shirt|sweater|dress)$/.test(tag)) return tag;
      if (outfit.tags.some((own) => own !== tag && own.endsWith(` ${tag}`) && COLOUR_WORD.test(own.split(' ')[0]))) return tag;
      const said = [...told.matchAll(new RegExp(`\\b(black|white|grey|blue|red|green|brown|yellow|pink|purple|orange) (?:[a-z-]+ )?${tag}\\b`, 'g'))].pop();
      const dyed = list.exact(`${said ? said[1] : (legs && below) || usual} ${tag}`);
      return dyed ? [dyed, ...(dyed.endsWith(` ${tag}`) ? [] : [tag])] : tag; // a red blouse is "red shirt" to it, so blouse is said too
    }) };
  };
  // "Dirty brown dungarees" is no tag, but "dirty clothes" is.
  const scuffed = (state) => {
    const list = loadTagList();
    const [how, ...rest] = state.split(' ');
    return list.exact(state) || (rest.length && PASSING.test(how) && (list.exact(`${how} ${plainWords(rest.join(' ')).split(' ').pop()}`) || list.exact(`${how} clothes`))) || state;
  };
  const applyOutfit = (person, outfits, states) => {
    const known = castMember(person.name);
    // For anyone under 18 this marks them bare, so the picture isn't sent at all.
    if (washing(outfitName(person.name)).wet) {
      const usual = (known && known.set && known.set.clothes) || [];
      const off = (tag) => !/^(?:holding|carrying|unworn)\b|\btowel\b/.test(tag) && (usual.includes(tag) || CLOTHING.test(tag) || KINDS.some((kind) => kind.test(tag)) || /\bholster$/.test(tag));
      return { ...person, tags: person.tags.filter((tag) => !off(tag)), worn: [], altered: [], from: 'story', bare: true, state: 'washing' };
    }
    const everyday = plainOutfit((known && known.set && known.set.clothes) || []);
    const age = ageOf(person);
    const grown = age ? age >= 18 : person.tags.includes('adult');
    const items = (sameName(states, person.name) || {}).items || [];
    const gone = items.filter(([, state]) => state === 'off').map(([garment]) => garment);
    // "Glasses: halfway down nose" says nothing without the glasses, and it isn't something to wear.
    const clothing = (words) => CLOTHING.test(words) || KINDS.some((kind) => kind.test(words));
    const changedNow = items.filter(([, state]) => state !== 'off').map(([garment, state]) => {
      const tag = scuffed(state);
      return !grown || loadTagList().exact(tag) || tag.includes(garment) || clothing(tag) ? { tag, on: true } : { tag: `${garment} ${tag}`, on: clothing(garment) };
    });
    const altered = [...new Set(changedNow.filter((item) => item.on).map((item) => item.tag))];
    const loose = changedNow.filter((item) => !item.on).map((item) => item.tag);
    const said = sameName(outfits, person.name);
    const outfit = inColour(keepOutfit(person, (said && { ...said, tags: wholeOutfit(fromStory(said.tags, person.name), person.name) }) || (items.length && { from: 'everyday', tags: person.tags.filter((tag) => CLOTHING.test(tag)) }), everyday), person);
    if (!outfit) return person;
    // The usual clothes go in only when nothing else is said, and only what's still on.
    const usual = outfit.from === 'everyday' && everyday.length ? everyday : outfit.tags;
    const still = usual.filter((tag) => !gone.some((garment) => kindOf(garment).test(tag)));
    const worn = [...new Set([...still, ...altered])];
    const bare = gone.length > 0 && !still.some((tag) => COVERS.test(tag));
    const against = oppositesOf(worn); // long sleeves left over from another outfit
    const others = person.tags.filter((tag) => !worn.includes(tag) && !everyday.includes(tag) && !against.includes(tag) && (/^(?:holding|carrying|unworn)\b/.test(tag) || (!CLOTHING.test(tag) && !gone.some((garment) => kindOf(garment).test(tag)))));
    return { ...person, tags: [...new Set([...others, ...loose, ...worn])], worn, altered: altered.filter((tag) => !still.includes(tag)), from: outfit.from, bare, state: [...gone.map((garment) => `${garment} off`), ...altered].join(', ') };
  };
  // ---- Hair and glasses follow the story too ----
  // The lorebook says how they usually are. The last thing the story did to them counts for more.
  const HAIRDO = /\b(?:ponytail|twintails|pigtails|buns?|braids?|updo|topknot|chignon|hair (?:up|down|knot)|knot of hair)\b/;
  const EYEWEAR = /^(?!.*\bsun)(?:.*\b)?(?:glasses|eyewear|spectacles)$/;
  const HAIR = /\b(?:hair|ponytail|bun|braids?|plaits?)\b/i;
  const DOES_HAIR = /\b(?:pull|tie|tying|put|twist|pin|clip|gather|sweep|swept|scrap|coil|wound|wind|loop|fasten|knot|pile|braid|plait|did|do)\w*\b/i;
  const LETS_DOWN = /\b(?:let|lets|letting|took|take|takes|taking|shook|shake|shakes|pull\w*|brought) (?:(?:my|her|his) )?(?:hair|it|ponytail|bun|braid)\b[^,;]{0,20}\b(?:down|loose|out)\b|\b(?:let|took|shook) down (?:my|her|his) hair\b|\bhair (?:\w+ )?(?:fell|falls|tumbl\w+|spill\w+|came|comes) (?:\w+ ){0,6}?(?:down|loose|free|around|over|about)\b|\bund(?:id|o|oes|oing) (?:my|her|his|the) (?:\w+ )?(?:hair|ponytail|bun|braid|plait)\b/i;
  const hairIn = (said, usual) => {
    // The last of them in the sentence is how it ends up.
    const down = said.search(LETS_DOWN);
    const does = said.search(DOES_HAIR);
    const done = does < 0 || NOT_YET.test(said.slice(Math.max(0, does - 40), does)) ? '' : said.slice(does);
    const own = usual.filter((tag) => HAIRDO.test(tag));
    const low = /\b(?:neck|nape|low)\b/i.test(done);
    const found = /\b(?:braid|plait)/i.test(done) ? ['braid']
      : /\bponytail\b/i.test(done) ? (!low && own.some((tag) => /ponytail/.test(tag)) ? own : [low ? 'low ponytail' : 'ponytail'])
        : /\b(?:bun|knot|chignon)\b/i.test(done) ? ['single hair bun', ...(low ? ['low bun at nape of neck'] : []), 'hair up']
          : /\b(?:hair|it|this|everything) (?:all )?(?:back )?(?:up|back)\b|\b(?:up|back) (?:my|her|his) hair\b/i.test(done) ? (/\b(?:in|with|by|using) (?:a|an|the|my|her|his) (?:[\w-]+ )?(?:hair)?-?(?:clip|claw|clasp|barrette|grip)\b/i.test(done) ? ['single hair bun', 'bun held by hair clip at back of head', 'hair up'] : own.length ? own : ['single hair bun', 'hair up']) : null;
    if (found && down <= does) return found;
    return down >= 0 && !NOT_YET.test(said.slice(Math.max(0, down - 40), down)) ? ['hair down'] : null;
  };
  const GLASSES = '(?:(?:my|her|his|the) )?(?:[\\w-]+ )?(?:glasses|spectacles)';
  const EYES_OFF = new RegExp(`\\b(?:t[ao]ok|tak(?:e|es|ing)|pull\\w*|slip\\w*|slid\\w*|whip\\w*) (?:off )${GLASSES}\\b(?! of)|\\b(?:t[ao]ok|tak(?:e|es|ing)|pull\\w*|slip\\w*|slid\\w*|whip\\w*) ${GLASSES} off\\b|\\bremov\\w+ ${GLASSES}\\b(?! of)|\\b(?:set|put|laid|fold\\w*) (?:my|her|his) (?:glasses|spectacles) (?:down|away|on the|in)\\b`, 'i');
  const EYES_ON = new RegExp(`\\b(?:put\\w*|slip\\w*|slid\\w*|push\\w*|settl\\w*) (?:(?:back )?on )?${GLASSES}(?: (?:back )?(?:on|up)\\b)?|\\b(?:through|behind|over(?: the (?:top|rims?) of)?) (?:my|her|his) (?:glasses|spectacles)\\b`, 'i');
  // Nobody sleeps in glasses and hoops. In bed they're off without being told, until they're up again.
  const TO_BED = /\b(?:g[eo]t(?:s|ting)?|climb\w*|crawl\w*|slip\w*|slid\w*) (?:back )?(?:into|in) (?:my |her |his |the )?bed\b|\bwent to sleep\b|\bpull\w* the (?:\w+ )?(?:quilt|duvet|covers|blankets?|bedclothes) (?:up|over|around|round|to)\b/i;
  const OUT_OF_BED = /\b(?:st(?:oo|an)d(?:s|ing)? up|on my feet|(?:went|walked|padded|came) (?:in)?to the (?!bed)|(?:went|walked|padded|came) down(?:stairs)?|w[ao]ke|woken|wak(?:es|ing)|awoke|out of bed|g[eo]t(?:s|ting)? (?:up|dressed)|threw (?:off|back) the)\b/i;
  // Round, rectangular, black-framed: one pair at a time, and their own unless the story puts them in others.
  const FRAMES = /^(?:round|rectangular|square|oval|semi-circular|triangular|heart-shaped|star-shaped|rimless|semi-rimless|under-rim|over-rim|\w+-framed) eyewear$/;
  const framesIn = (said, looks) => {
    if (!/\b(?:glasses|spectacles|eyewear|frames)\b/i.test(said)) return '';
    const mine = looks.filter((tag) => FRAMES.test(tag)).map((tag) => tag.split(' ')[0]);
    let frames = '';
    for (const [all, before, at] of [...said.matchAll(/((?:[\w-]+,? ){0,5})(?:glasses|spectacles|eyewear|frames)\b/gi)].map((found) => [found[0], found[1], found.index])) {
      const lead = said.slice(Math.max(0, at - 30), at) + before;
      const on = /\b(?:put\w*|wear\w*|wore|slip\w*|slid\w*|push\w*|had|has|in|with|try\w*|tried|swap\w*|chang\w*)\b/i.test(lead) && !NOT_YET.test(lead.replace(before, ''));
      if (!on || (/\b(?:t[ao]ok|tak(?:e|es|en|ing)|slip\w*|pull\w*|slid\w*) off\b|\bremov\w+/i.test(lead))) continue;
      const shape = (before.toLowerCase().match(/\b(?:round|rectangular|square|oval|semi-circular|triangular|heart-shaped|star-shaped)\b/) || [])[0];
      if (/\b(?:own|usual|normal|regular|proper|old)\b/i.test(before) || mine.includes(shape)) frames = 'own';
      else if (shape) frames = `${shape} eyewear`;
    }
    return frames;
  };
  const lookKey = () => `looksNow:${storyKey()}`; // holds snippets of story, so in Violentmonkey's storage only
  // Whose hair a sentence is about: in a reply, I is the one drawn, unless nobody there says I.
  const looksNow = (person) => {
    const story = storyNow();
    const name = outfitName(person.name);
    const { looks = [], kind } = (castMember(name) || {}).set || {};
    const now = { hair: null, eyes: '', bed: '', hairBack: 0, eyesBack: 0, bedBack: 0 };
    if (!looks.length || isMe(name)) return now;
    const lines = story.split('\n').map((line) => ({ size: line.length, his: /^\s*~/.test(line), text: line.replace(/^\s*~/, '').replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/g, ' ') }));
    const roleplay = lines.some((line) => line.his);
    const narrates = roleplay && lines.some((line) => !line.his && /\bI\b/.test(line.text));
    // Who else could "she" be? Only another woman. And "I", in the story's own lines, is the one they never name.
    const others = cast.filter((other) => other.on && !isMe(other.name) && other.name !== name);
    const alone = !others.some((other) => { const theirs = (other.set || {}).kind; return !theirs || theirs === kind; });
    const named = (who) => { const first = new RegExp(`\\b${asPattern(who.split(' ')[0])}\\b`, 'gi'); return lines.reduce((sum, line) => sum + (line.his ? 0 : (line.text.match(first) || []).length), 0); };
    const teller = others.every((other) => named(other.name) > named(name));
    const called = new RegExp(`\\b${asPattern(name.split(' ')[0])}\\b`, 'i');
    const she = kind === 'boy' ? /\b(?:he|his)\b/i : /\b(?:she|her)\b/i;
    let started = false;
    let left = story.length; // how much of the story comes after the line being read
    for (const { his, text, size } of lines) {
      left = Math.max(0, left - size - 1);
      let about = false; // hair was mentioned just before, so "it" can be her hair
      for (const said of text.split(/(?<=[.!?;])\s+/)) {
        const fresh = said.match(NEW_SCENE);
        if (fresh && !/minute|meanwhile|^\W*later/i.test(fresh[0])) { now.hair = null; now.eyes = now.eyes && 'on'; now.bed = ''; started = true; }
        const hers = called.test(said) || (!his && narrates ? teller && /\b(?:I|my)\b/i.test(said) : alone && she.test(said) && !/\b(?:a|an|the) (?:\w+ )?(?:woman|girl|man|boy|waitress|waiter|stranger|guard|nurse)\b/i.test(said));
        const hair = HAIR.test(said);
        if (hers) {
          const frames = framesIn(said, looks);
          if (frames) { now.frames = frames; now.framesBack = left; }
          if (hair || (about && /\bit\b/i.test(said))) { const done = hairIn(said, looks); if (done) { now.hair = done; now.hairBack = left; } about = true; }
          const [off, on] = [said.search(EYES_OFF), said.search(EYES_ON)];
          if (off >= 0 && off >= on && !NOT_YET.test(said.slice(Math.max(0, off - 40), off))) { now.eyes = 'off'; now.eyesBack = left; }
          else if (on >= 0 && !NOT_YET.test(said.slice(Math.max(0, on - 40), on))) { now.eyes = 'on'; now.eyesBack = left; if (now.bed) now.bed = 'reading'; }
          if (frames && now.eyes === 'off' && /\b(?:put|puts|putting|swapp?\w*|chang\w*|wearing|wore|tried|trying) /i.test(said.replace(/^.*\b(?:off|removed)\b/i, ''))) { now.eyes = 'on'; now.eyesBack = left; }
          const [down, up] = [said.search(TO_BED), said.search(OUT_OF_BED)];
          const does = (at) => at >= 0 && !NOT_YET.test(said.slice(Math.max(0, at - 40), at).split(/,\s*(?:so|but|then|and then)\b/).pop());
          if (does(down) && down > up) { now.bed = 'asleep'; now.bedBack = left; } else if (does(up)) { now.bed = 'up'; now.bedBack = left; }
        } else about = hair && about;
      }
    }
    // Once the line has slid off the page, the saved answer stands in for it.
    const saved = (GM_getValue(lookKey(), {}) || {})[name];
    if (saved && !started && (saved.slid || !story.includes(saved.from[0])) && !goneFrom(saved.from, story, saved.size)) {
      const undid = undoneSince(saved.from, saved.tail, story, saved.size);
      const still = (back) => !undid || back > undid;
      if (!now.hair && saved.hair && still(saved.hairBack)) { now.hair = saved.hair; now.hairBack = 1e9; now.slid = true; }
      if (!now.eyes && saved.eyes && still(saved.eyesBack)) { now.eyes = saved.eyes; now.eyesBack = 1e9; now.slid = true; }
      if (!now.frames && saved.frames && still(saved.framesBack || 0)) { now.frames = saved.frames; now.framesBack = 1e9; }
      if (!now.bed && saved.bed && still(saved.bedBack || 0)) { now.bed = saved.bed; now.bedBack = 1e9; now.slid = true; }
    }
    if (story.length > 400) GM_setValue(lookKey(), { ...(GM_getValue(lookKey(), {}) || {}), [name]: { ...now, from: signs(story), tail: tails(story), size: story.length } });
    return now;
  };
  // What isn't true of them just now, and what is instead.
  const LOOSE_HAIR = /^(?:(?:very |absurdly )?long|big|flowing|messy) hair$/;
  const looksChange = (person) => {
    const { looks = [] } = (castMember(person.name) || {}).set || {};
    const { hair: styled, eyes: told, bed, frames: pair } = looksNow(person);
    const { wet } = washing(outfitName(person.name));
    const hair = wet && looks.some((tag) => HAIRDO.test(tag)) ? ['hair down'] : styled;
    const eyes = wet || bed === 'asleep' ? 'off' : told;
    const framed = looks.some((tag) => FRAMES.test(tag));
    const frames = framed && eyes !== 'off' && pair && pair !== 'own' ? pair : '';
    const inBed = wet || bed === 'asleep' || bed === 'reading';
    const up = !!hair && hair.includes('hair up') && !hair.some((tag) => looks.includes(tag));
    const gone = looks.filter((tag) => (up && LOOSE_HAIR.test(tag)) || (hair && HAIRDO.test(tag) && !hair.includes(tag)) || (eyes === 'off' && EYEWEAR.test(tag)) || (frames && FRAMES.test(tag)) || (inBed && /\b(?:earrings?|necklace)$/.test(tag)));
    return { gone, add: [...(hair ? hair.filter((tag) => !looks.includes(tag)) : []), ...(frames ? [frames] : [])], hair, eyes, frames, strange: (tag) => framed && FRAMES.test(tag) && tag !== frames && (!!frames || !looks.includes(tag)), wears: looks.some((tag) => EYEWEAR.test(tag)) };
  };
  const rightNow = (person) => {
    const { gone, add, eyes, wears } = looksChange(person);
    const style = add.filter((tag) => !FRAMES.test(tag));
    const frames = add.find((tag) => FRAMES.test(tag));
    const said = [style.length && `hair now: ${style.join(', ')}`, frames && `glasses now: ${frames}`, eyes === 'off' && wears && 'glasses are off', gone.length && `so not: ${gone.join(', ')}`].filter(Boolean);
    return said.length ? `; Right now, because the story says so: ${said.join('; ')}` : '';
  };
  const applyLooks = (person) => {
    const { gone, add, hair } = looksChange(person);
    const { looks = [] } = (castMember(person.name) || {}).set || {};
    if (!hair && looks.some((tag) => HAIRDO.test(tag)) && !person.tags.some((tag) => /^no /.test(tag) && HAIRDO.test(tag))) person = { ...person, tags: person.tags.filter((tag) => !HAIRDO.test(tag) || looks.includes(tag)) };
    if (!gone.length && !add.length) return person;
    return { ...person, tags: [...new Set([...person.tags.filter((tag) => !gone.includes(tag) && !(hair && HAIRDO.test(tag)) && !(hair && hair.some((own) => /hair clip/.test(own)) && /^(?:hair ?clip|barrette|hair ornament)s?$/.test(tag)) && !(!add.some((own) => FRAMES.test(own)) && gone.some((own) => EYEWEAR.test(own)) && EYEWEAR.test(tag))), ...add, ...gone.map((tag) => `no ${tag}`)])] };
  };
  // Takes a garment out of "wearing a black hoodie over a red dress" when it isn't one of theirs.
  const undress = (text, stray, man, hidden = () => false) => text.split(/(?<=[.!?])\s+/).map((line) => {
    const word = '(?!(?:and|over|under|beneath|with|in|wearing|a|an|the|her|his)\\b)[a-z-]+';
    const thing = (noun) => `(?:(?:an?|the|her|his) )?(?:${word} ){0,3}?${noun}\\b`;
    const nouns = [...new Set((line.toLowerCase().match(/[a-z-]+/g) || []).filter((noun) => ((BODY.test(noun) || OVER.test(noun)) && stray(noun)) || hidden(noun)))];
    let out = line;
    for (const noun of nouns) {
      const at = out.toLowerCase().search(new RegExp(`\\b${noun}\\b`));
      const before = out.slice(0, Math.max(0, at));
      const who = (before.match(/\b(?:woman|girl|she|her|man|boy|he|his|viewer|person)\b/gi) || []).pop() || '';
      if (who && !(man ? /^(?:man|boy|he|his)$/i : /^(?:woman|girl|she|her)$/i).test(who)) continue;
      const worn = before.search(/\b(?:wearing|wears|dressed in|clad in|in)\b(?![\s\S]*\b(?:wearing|wears|dressed in|clad in|in)\b)/i);
      if (worn < 0 || /\b(?:hold|carry|carries|reach|tak|fold)\w*\b/i.test(before.slice(worn))) continue;
      const had = out;
      out = out.replace(new RegExp(`(\\b(?:wearing|wears|in) |, |\\band )${thing(noun)} (?:over|under|beneath|with|and) `, 'i'), '$1');
      if (out === had) out = out.replace(new RegExp(`(?:,? and|,| over| under| beneath| with) ${thing(noun)}`, 'i'), '');
      if (out === had) out = out.replace(new RegExp(`,?(?: and)?(?: (?:she|he))?(?: is)? (?:wearing|wears|dressed in|clad in|in) ${thing(noun)}`, 'i'), '');
    }
    return out;
  }).join(' ').replace(/\s+([.,])/g, '$1').trim();
  const TEXTURE = /^(?:curly|wavy|straight) hair$/;
  const applySet = (someone) => {
    const person = applyLooks(someone);
    const known = castMember(person.name);
    const { kind, looks, clothes } = (known && known.set) || {};
    if (!looks) return person;
    const dropped = looks.filter((tag) => person.tags.includes(`no ${tag}`));
    const kept = looks.filter((tag) => !dropped.includes(tag));
    const part = (tag) => HUE.test(tag) && (tag.match(COLOURED) || [])[1];
    const fixed = kept.map(part).filter(Boolean);
    const drafted = person.tags.filter((tag) => !looks.some((look) => tag === `no ${look}`) && !fixed.includes(part(tag)) && !(TEXTURE.test(tag) && looks.some((look) => TEXTURE.test(look)))
      && !(kind && PEOPLE.test(tag)));
    const tags = [...(kind ? [kind] : []), ...kept, ...drafted];
    return { ...person, tags: [...new Set(person.worn || tags.some((tag) => CLOTHING.test(tag)) ? tags : [...tags, ...clothes])] };
  };
  const outfit = (person) => person.tags.filter((tag) => GARMENT.test(tag)).sort().join();
  const clothesWarning = () => {
    const ageless = draft.people.filter((person) => !ageOf(person)).map((person) => person.name);
    const askAge = ageless.length ? ` I don't know how old ${ageless.join(' or ')} is, so type it in.` : '';
    const bare = draft.people.filter((person) => !outfit(person) && person.state !== 'washing').map((person) => person.name);
    if (bare.length) return ` No clothes listed for ${bare.join(' or ')}, so add some, such as grey jacket.${askAge}`;
    return new Set(draft.people.map(outfit)).size < draft.people.length ? ' Two of them are wearing the same thing, so change one if that\'s not right.' + askAge : askAge;
  };

  // The lorebook's characters, with the ones in this scene switched on.
  let cast = [];
  let pageBook = []; // read from the page each time the panel opens
  const bookKey = () => `book:${storyKey()}`;
  const earlierText = (dropSpeech) => {
    const editor = storyEditor();
    const story = editor ? readEditor(editor) : '';
    const at = chosen ? story.lastIndexOf(chosen.text) : -1;
    if (at <= 0) return { older: '', recent: '' };
    // In his roleplays the player's turns start with ~, which says who "I" is.
    const me = meBox.value.trim() || 'Player';
    const older = [];
    const recent = [];
    let length = 0;
    for (const line of story.slice(0, at).split('\n').reverse()) {
      const isBreak = /^\s*(?:\*\s*){3}$|^\s*⁂\s*$/.test(line);
      const text = isBreak ? '(New scene)' : tidy(line, dropSpeech);
      if (!/[\p{L}\d]/u.test(text)) continue;
      const marked = /^\s*~/.test(line) ? `(${me}'s turn) ${text}` : text;
      if (length + marked.length > +readBox.value) {
        if (!length) recent.push(lastPart(marked, +readBox.value));
        break;
      }
      length += marked.length;
      (older.length || (recent.length && length > RECENT_CHARS) ? older : recent).push(marked);
    }
    return { older: older.reverse().join('\n'), recent: recent.reverse().join('\n') };
  };
  const showCast = () => {
    const chip = (person) => {
      const el = make('button', `${BUTTON}padding:8px 12px;`, `${person.name} ×`);
      on(el, 'click', () => { person.on = false; person.talked = true; showCast(); });
      return el;
    };
    const others = cast.filter((person) => !person.on);
    const picker = make('select', `${FIELD}width:auto;`);
    picker.append(...['Add someone', ...others.map((person) => person.name)].map((name) => make('option', '', name)));
    on(picker, 'change', () => { Object.assign(others[picker.selectedIndex - 1], { on: true, talked: false }); showCast(); });
    castRow.replaceChildren(...(cast.length ? ['In the scene:', ...cast.filter((person) => person.on).map(chip)] : []), ...(others.length ? [picker] : []));
  };
  // Somebody who's only talked about comes out of the answer. If the answer gave them the player's part, the player gets it back.
  const putRight = (answer) => {
    const absent = (item) => { const known = castMember(item.name); return known && known.talked && !known.on && !isMe(known.name) ? known : null; };
    const me = castMember(meBox.value.trim());
    const wrong = answer.people.filter(absent);
    if (!wrong.length) return;
    const kind = (person) => ((person || {}).set || {}).kind;
    const mine = me && !answer.people.some((person) => isMe(person.name)) && wrong.find((item) => kind(me) && kind(absent(item)) === kind(me) && !isYoung(absent(item)));
    if (!mine && wrong.length === answer.people.length) return;
    const from = mine && absent(mine);
    const { looks = [], clothes = [] } = (from && from.set) || {};
    const theirs = (tag) => tag !== kind(me) && !PEOPLE.test(tag) && (looks.includes(tag) || clothes.includes(tag) || GARMENT.test(tag));
    for (const key of ['people', 'outfits', 'states', 'moods']) answer[key] = answer[key].flatMap((item) => {
      const known = absent(item);
      if (!known) return [item];
      if (known !== from || !/^(?:people|moods)$/.test(key)) return [];
      return [{ ...item, name: me.name, tags: item.tags.filter((tag) => !theirs(tag)) }];
    });
    if (!from) return;
    const called = new RegExp(`\\b${asPattern(from.name)}\\b|\\b${asPattern(from.name.split(' ')[0])}\\b`, 'g');
    for (const key of ['now', 'summary']) answer[key] = answer[key].replace(called, me.name);
    // A garment of theirs goes from the sentence too.
    const wear = clothes.filter((tag) => GARMENT.test(tag)).map((tag) => asPattern(tag.split(' ').pop()));
    if (wear.length) answer.summary = answer.summary.replace(new RegExp(`\\b((?:an?|the) (?:man|woman)) (?:in|wearing) (?:an?|his|her) (?:[\\w-]+ ){0,3}(?:${wear.join('|')})\\b`, 'gi'), '$1');
  };
  const onlyTalkedAbout = () => {
    const names = cast.filter((person) => person.talked && !person.on).map((person) => person.name);
    return names.length ? [`These people are talked about but are not there. Never draw them, and never give anyone else their name, looks or clothes: ${names.join(', ')}.`] : [];
  };
  const findCast = () => {
    const before = storyNow();
    const at = chosen ? before.lastIndexOf(chosen.text) : -1;
    const near = `${at > 0 ? lastLines(before.slice(0, at).trimEnd(), 1500).replace(/^\s*>.*$/gm, '') : ''}\n${chosen ? chosen.text : ''}`;
    cast = (pageBook.length ? pageBook : load(bookKey(), [])).map((person) => {
      const found = presence(person, near, before);
      return { ...person, on: found === 'here', talked: found === 'talked', near: inScene(person, near) };
    });
    showCast();
  };
  on(bookButton, 'click', () => bookFile.click());
  on(bookFile, 'change', async () => {
    try {
      const people = readLorebook(JSON.parse(await bookFile.files[0].text()).entries);
      if (people.length) {
        store(bookKey(), people);
        pageBook = people;
        findCast();
      }
      say(people.length ? `Found ${people.length} characters. Check who's in the scene, then tap Draft prompt.` : 'That lorebook has no characters with an Appearance line.');
    } catch (error) {
      say('I couldn\'t read that file. Pick a .lorebook file.');
    }
    bookFile.value = '';
  });

  let choices = [];
  let chosen = null;
  const choose = (choice) => {
    chosen = choice;
    clearDraft();
    sceneBox.value = choice ? tidy(choice.text, speechBox.checked) : '';
    say(choice ? choice.note : 'I can\'t find any story text on this page.');
    if (choice && sceneBox.value.length < choice.text.length / 2) status.textContent += ' Most of it was speech, which is left out. Untick the box below to keep it.';
    if (choice && !sceneBox.value) say('Nothing left once the speech came out. Untick Leave out speech.');
    sources.replaceChildren(...choices.map((item) => {
      const pill = make('button', `${BUTTON}padding:8px 12px;${item === choice ? '' : DARK}`, item.name);
      on(pill, 'click', () => { readyFor = ''; choose(item); });
      return pill;
    }));
    findCast();
  };

  const showTokenRow = (open) => {
    show(tokenRow, open ? 'flex' : 'none');
    if (!open) return;
    folds.tools.el.open = true;
    tokenBox.focus();
  };
  on(tokenButton, 'click', () => showTokenRow(tokenRow.style.display === 'none'));
  on(tokenSave, 'click', () => {
    const token = tokenBox.value.replace(/\s|^Bearer/g, '');
    if (token.length < 20) {
      say('That looks too short to be a token. It usually starts with pst-.');
      return;
    }
    store('token', token);
    tokenBox.value = '';
    showTokenRow(false);
    say('Token saved. Tap Draft prompt.');
  });

  // One press, or one finished passage when that setting is on, sends one request.
  const makeDraft = async (how) => {
    const byItself = how === true; // a click passes its event here
    const token = load('token', '');
    const scene = sceneBox.value.trim();
    if (!token) {
      say('Paste your NovelAI API token first. It stays in Violentmonkey on this phone.');
      showTokenRow(true);
      return;
    }
    if (!scene) {
      say('There\'s nothing to draw yet.');
      return;
    }
    clearDraft();
    checkStory();
    draftedAt = Date.now();
    timing = { started: draftedAt, wrote: writtenAt, quiet: byItself ? settleTime() / 1000 : null, auto: byItself, goes: byItself && triedFor === passageNow() ? tries + 1 : 1 };
    draftedText = seenText;
    draftedPassage = passageNow();
    draftedLength = storyNow().length;
    const run = draftRun;
    draftButton.disabled = true;
    say('Searching Danbooru\'s tags...');
    try {
      await wait(50); // lets the message show first
      const list = loadTagList();
      if (run !== draftRun) return;
      const earlier = earlierText(speechBox.checked);
      const wholeText = `${earlier.older}\n${earlier.recent}\n${scene}`;
      earlier.clothes = clothesMentions(`${earlier.older}\n${earlier.recent}\n${scene}`);
      const wholeStory = storyTurns(true) || wholeText; // what people say they'll do isn't a move
      earlier.moves = movesIn(wholeStory);
      const driving = !!stillDriving(wholeStory);
      const spots = keepPlace(driving ? { here: null, left: [], since: '' } : whereabouts(wholeStory), driving);
      earlier.where = whereLine(spots, driving);
      earlier.turns = markTurns;
      const matches = list.search([[splitScene(scene)[1], 3], [splitScene(scene)[0], 1], [earlier.recent, 0.5]], 90);
      say('Asking NovelAI for tags...');
      const view = pickView();
      goBack();
      mendOutfits();
      const lastOutfits = Object.fromEntries(Object.entries(load(outfitKey(), {})).filter(([name, tags]) => !anotherStory(name, tags)));
      const shown = cast.filter((person) => person.on && !isMe(person.name));
      const owners = whoWears(`${storyTurns(speechBox.checked)}\n${wholeText}`, shown);
      const keptOff = new Set();
      // A tie of his that slipped into the last picture shouldn't be handed on.
      for (const person of shown) if (lastOutfits[person.name]) lastOutfits[person.name] = lastOutfits[person.name].filter((tag) => !notTheirs(owners, [], list)(tag, person));
      const answer = await askModel(token, scene, earlier, cast.filter((person) => person.on && !(view !== 'in' && isMe(person.name))).map((person) => `${person.name}: ${ageOf(person) ? `${ageOf(person)} years old; ` : ''}${describe(person)}${isMe(person.name) ? '' : rightNow(person)}${lastOutfits[person.name] && !washing(person.name).wet ? `; Outfit in the last picture: ${lastOutfits[person.name].join(', ')}` : ''}`).join('\n'), [...viewRules(view), ...onlyTalkedAbout(), ...notInPicture(), ...newMoment()], matches);
      putRight(answer);
      if (answer.place.where && !answer.place.tags.length) {
        const named = [...answer.place.where.matchAll(new RegExp(`\\b(${PLACE_WORD})\\b`, 'gi'))].map((found) => placeNamed(found[1]));
        const spot = named.find(({ kind }) => kind === 'room') || named[0];
        if (spot) answer.place.tags = [list.exact(spot.tag) || spot.tag, spot.kind === 'out' ? 'outdoors' : 'indoors'];
      }
      // A Character line for the player says the same as an Unseen line, so it counts as one.
      const myLine = view !== 'in' && answer.people.find((person) => isMe(person.name));
      if (myLine && !answer.unseen.length) answer.unseen = [...new Set([...myLine.tags, ...((sameName(answer.outfits, myLine.name) || {}).tags || [])])];
      // "Her light frown, his embarrassed": each look goes to the one it belongs to.
      const other = { man: ['his', 'her'], woman: ['her', 'his'] }[myWord()];
      const onlyOne = answer.people.filter((person) => !isMe(person.name));
      // "His face and hand in focus" is a picture of him, whatever it was meant for.
      const hisWord = { man: 'his', woman: 'her' }[myWord()];
      const onlyHis = !!hisWord && !onlyOne.some((person) => person.tags.includes({ man: 'boy', woman: 'girl' }[myWord()]));
      const meWord = `(?:${onlyHis ? `${hisWord === 'his' ? 'him' : 'her'}|` : ''}(?:the )?(?:player|viewer)|${asPattern((meBox.value.trim() || 'the player').split(' ')[0])})`;
      const ofMe = (shot) => new RegExp(`\\b(?:perspective|view|sight|glimpse|portrait|close-?up|shot) (?:of|on) ${meWord}\\b(?!['’]s)`, 'i').test(shot.why) || shot.tags.some((tag) => onlyHis && new RegExp(`^${hisWord} .*\\bface\\b.*\\b(?:focus|close|cent(?:er|re))\\b`, 'i').test(tag));
      if (view !== 'in' && answer.shots.length > 1) {
        // One of each kind always stays, or there'd be nothing to pick.
        const mine = answer.shots.filter((shot) => !shot.pov && ofMe(shot));
        for (const shot of mine) shot.face = [];
        answer.shots = answer.shots.filter((shot) => !mine.includes(shot) || !answer.shots.some((other) => !mine.includes(other) && other.pov === shot.pov && other.both === shot.both));
      }
      // "Ryan: wide eyes" is Ryan's, and so is what follows, until the next name.
      if (view !== 'in' && meBox.value.trim()) for (const shot of answer.shots) {
        let whose = '';
        shot.face = shot.face.filter((tag) => {
          const label = tag.match(/^([\p{L}][\p{L}'’ -]*?)\s*[:=]\s*(?=\S)/u);
          if (label) whose = label[1];
          return !whose || !(isMe(whose) || whose.toLowerCase() === myWord() || /^(?:the )?(?:viewer|player)$/i.test(whose));
        });
        shot.tags = shot.tags.filter((tag) => !new RegExp(`^(?:${{ man: 'his', woman: 'her' }[myWord()] && onlyOne.every((person) => !person.tags.includes({ man: 'boy', woman: 'girl' }[myWord()])) ? `${{ man: 'his', woman: 'her' }[myWord()]}|` : ''}${asPattern(meBox.value.trim().split(' ')[0])}['’]s) (?:\\w+ )?(?:face|eyes|expression|gaze|mouth|smile|eyebrows?)\\b`, 'i').test(tag));
      }
      if (view !== 'in' && other && onlyOne.length === 1 && onlyOne[0].tags.includes({ his: 'girl', her: 'boy' }[other[0]])) for (const shot of answer.shots) {
        shot.face = shot.face.filter((tag) => !new RegExp(`^${other[0]}\\s`, 'i').test(tag)).map((tag) => tag.replace(new RegExp(`^${other[1]}\\s+`, 'i'), ''));
      }
      // "Sitting room" isn't a tag, and "living room" is.
      const roomTag = (tag) => { const spot = !list.exact(tag) && PLACES.find(({ words }) => words.includes(tag)); return (spot && list.exact(spot.tag)) || tag; };
      for (const group of [answer, answer.place]) group.tags = [...new Set(group.tags.map(roomTag))];
      // "Wearing flats" is just flats.
      const bare = (tags) => tags.map((tag) => (/^wearing \S/.test(tag) && !list.exact(tag) ? tag.replace(/^wearing (?:an? )?/, '') : tag));
      for (const group of [answer, ...answer.people, ...answer.outfits, ...answer.shots]) group.tags = bare(group.tags);
      answer.unseen = bare(answer.unseen);
      const keptOn = keepDressed(answer, `${earlier.recent.slice(-1500)}\n${scene}`);
      // It asked for a picture without the player, then put them in it: "man at stove in background". So they belong in it.
      if (view === 'auto' && answer.view === 'out' && answer.shots.some((shot) => shot.both)) {
        const mine = new RegExp(`\\b(?:${myWord()}|${myWord() === 'man' ? 'him (?:on|in|at|by|beside|behind|opposite|sitting|standing)|' : ''}${asPattern((meBox.value.trim() || 'the player').split(' ')[0])})\\b`, 'i');
        const kind = { man: 'boy', woman: 'girl' }[myWord()];
        const alike = answer.people.some((person) => !isMe(person.name) && person.tags.includes(kind));
        if (kind && !alike && answer.shots.some((shot) => !shot.pov && !shot.both && shot.tags.some((tag) => mine.test(tag) && !/^(?:looking|facing|watching|gazing|glancing)\b/.test(tag)))) answer.view = 'with';
      }
      // The same when its own shots are of the two of them: "both of them small in the frame", "his hand on his knee in the middle ground".
      const TWO = /\b(?:both|two) of (?:them|us)\b|\bthem both\b|\bbetween them\b|\b(?:two|both) (?:people|figures|bodies)\b/i;
      if (view === 'auto' && answer.view !== 'pov' && answer.view !== 'with' && onlyOne.length === 1 && onlyHis && castMember(meBox.value.trim())) {
        const counted = answer.tags.some((tag) => /^(?:2people|couple|1boy|1girl)$/.test(tag) && tag !== { man: '1girl', woman: '1boy' }[myWord()]);
        const placed = (shot) => shot.tags.some((tag) => TWO.test(tag) || new RegExp(`^${hisWord} (?:\\w+ )?(?:hands?|arms?|knees?|legs?|back|shoulders?|body|silhouette|figure)\\b.*\\b(?:ground|frame|side|edge|foreground|background|knee|lap|beside|next to)\\b`, 'i').test(tag));
        // The sentence has a man in it, and there's no other man it could be. Saying "camera" counts for more than that, unless a camera shot has him in it.
        const told = new RegExp(`\\b${myWord()}\\b`, 'i').test(answer.summary);
        const inShot = (shot) => shot.tags.some((tag) => /\bboth of them\b/i.test(tag) || new RegExp(`^focus(?:ed)? on ${hisWord} .*\\bon ${hisWord}\\b`, 'i').test(tag)) || (myLine && placed(shot));
        if (counted && (told || myLine) && (!answer.view ? told : answer.shots.some((shot) => !shot.pov && !shot.both && inShot(shot)))) answer.view = 'with';
      }
      // "What she sees: his torso and face" isn't through his eyes. It's through hers.
      if (view !== 'in' && onlyHis && onlyOne.length === 1) {
        const she = hisWord === 'his' ? 'she' : 'he';
        const herEyes = (shot) => shot.pov && (new RegExp(`\\b(?:what|as) ${she} sees\\b|\\b${hisWord === 'his' ? 'her' : 'his'} (?:own )?(?:view|eyes|perspective|point of view)\\b`, 'i').test(shot.why) || shot.tags.some((tag) => new RegExp(`^${hisWord} (?:\\w+ )?(?:body|torso|face|chest)\\b(?!.*\\b(?:edge|foreground)\\b)`, 'i').test(tag)));
        const povs = answer.shots.filter((shot) => shot.pov);
        if (povs.length && povs.every(herEyes)) { if (view === 'auto' && answer.view !== 'out') answer.view = 'with'; } else answer.shots = answer.shots.filter((shot) => !herEyes(shot));
      }
      // "Beside her", when they're at opposite ends of the sofa.
      const [apart] = answer.now.match(/\b(?:at|on) the (?:other|opposite|far) (?:end|side)(?: of the \w+)?\b/i) || [];
      if (apart && view !== 'in' && onlyOne.length === 1 && !/\b(?:other|opposite|far) (?:end|side)\b/i.test(answer.summary)) answer.summary = answer.summary.replace(/\b(?:(?:right|close|directly) )?(?:beside|next to) (?:her|him|the viewer|the man|the woman)\b/i, apart.toLowerCase());
      // Two people touching can't be a picture of one of them.
      const contact = view !== 'in' && touching(answer);
      if (view === 'auto' && contact && answer.view !== 'pov') answer.view = 'with';
      if (contact) rightHold(answer, scene, list);
      // No shot was written for the two of them, so the camera's are, as they stand. The ones without him lose "towards him" below.
      if (answer.view === 'with' && !answer.shots.some((shot) => shot.both)) answer.shots.push(...answer.shots.filter((shot) => !shot.pov).map((shot) => ({ ...shot, both: true, tags: [...shot.tags], face: [...shot.face], hides: [...shot.hides] })));
      if (view !== 'in' && onlyOne.length === 1 && onlyHis) for (const shot of answer.shots.filter((item) => !item.both && !item.pov)) {
        const him = hisWord === 'his' ? 'him' : 'her';
        shot.tags = shot.tags.filter((tag) => !TWO.test(tag)).map((tag) => (list.exact(tag) ? tag : tag.replace(new RegExp(` (?:out )?(?:towards?|at|to|near|beside|next to|facing|behind|from|with|by|across from) ${him}\\b(?= |$)`, 'gi'), ''))).filter((tag) => list.exact(tag) || him === 'her' || !/\bhim\b/i.test(tag));
      }
      // With the player out of the picture, what's theirs goes too: what they're doing, what only they're using, and the shots aimed at them.
      let playersOwn = () => false;
      let props = [];
      if (view !== 'in' && other && onlyOne.length === 1 && onlyOne[0].tags.includes({ his: 'girl', her: 'boy' }[other[0]])) {
        playersOwn = doersIn(`${answer.now} ${answer.summary}`, [onlyOne[0].name]);
        const self = `(?:${other[0] === 'his' ? 'his|him' : 'her'}|(?:the )?${myWord()}(?:['’]s)?|${asPattern((meBox.value.trim() || 'the player').split(' ')[0])}(?:['’]s)?)`;
        const aimed = new RegExp(`\\b(?:close-?up|shot|focus(?:ed)?|portrait|framed|tight|zoomed)\\b[^,]*\\b(?:on|of|in on)\\b[^,]*\\b${self}\\b`, 'i');
        const about = new RegExp(`^${self}\\b(?!.*\\b${other[1] === 'her' ? 'her' : 'his|him'}\\b)`, 'i');
        const good = answer.shots.filter((shot) => shot.both || !shot.tags.some((tag) => aimed.test(tag)));
        // One of each kind always stays, or there'd be nothing to pick.
        answer.shots = answer.shots.filter((shot) => good.includes(shot) || !good.some((kept) => kept.pov === shot.pov && kept.both === shot.both));
        for (const shot of answer.shots) if (!shot.both) shot.tags = shot.tags.filter((tag) => !about.test(tag));
        if (answer.view === 'out') {
          const theirs = (tag) => onlyOne[0].tags.some((own) => own.includes(tag));
          props = answer.tags.filter((tag) => PROP.test(tag) && !theirs(tag) && !answer.place.tags.includes(tag) && playersOwn(tag));
          for (const shot of answer.shots) {
            if (shot.both) shot.tags.push(...props.filter((tag) => !shot.tags.some((own) => own.includes(tag)) && !shot.hides.some((own) => own.includes(tag))));
            else if (!shot.pov) shot.tags = shot.tags.filter((tag) => !props.some((prop) => new RegExp(`\\b${prop}\\b`).test(tag)));
          }
          answer.tags = answer.tags.filter((tag) => !props.includes(tag));
        }
      }
      if (run === draftRun) say('Checking the tags...');
      if (run !== draftRun) return;
      // The story's own comings and goings back the answer up, in case it forgot the car.
      const named = `${answer.place.where} ${answer.place.tags.join(' ')}`;
      // Somewhere else only counts if the story named it after they got in. A window or a street doesn't.
      const ride = stillDriving(wholeStory).toLowerCase();
      const elsewhere = answer.place.tags.join(' ').toLowerCase().split(/[^a-z]+/).some((word) => word.length > 3 && !/^(?:indoors|outdoors|inside|outside|interior|window|room|building|night|evening|rain|street|road|city|lights?|dark|sitting|seat|place)$/.test(word) && ride.includes(word));
      const forgot = !elsewhere && !/\b(?:car|van|taxi|cab|truck|lorry|vehicle|train|bus|plane|boat|hatchback)\b/i.test(named) && !!ride;
      if (forgot) answer.place = { where: 'inside a car', tags: ['car interior', 'car seat'] };
      const invented = driving ? [] : madeUp(answer, spots);
      const inCar = invented.some((spot) => spot.kind === 'ride') ? false : forgot || /\b(?:in|inside) (?:[\w-]+ ){0,4}(?:car|van|taxi|cab|truck|lorry|hatchback)\b(?! park)/i.test(answer.place.where) || /\b(?:car|van|taxi|cab|truck|lorry|vehicle|hatchback)\b/i.test(answer.place.tags.join(' ')) && /\binterior\b|\bseat/.test(answer.place.tags.join(' '));
      const movedOnNote = inCar ? '' : catchUp(answer, spots, list, invented, scene);
      if (!inCar && spots.here && spots.here.tag !== 'outdoors' && namesPlace(answer.place.where, spots.here) && !answer.place.tags.some((tag) => namesPlace(tag, spots.here))) answer.place.tags.unshift(list.exact(spots.here.tag) || spots.here.tag);
      const finished = finishedWith(wholeStory);
      for (const group of [answer, ...answer.people, ...answer.shots]) group.tags = group.tags.filter((tag) => !finished(list.exact(tag) || tag) && !(finished('smoking') && /\bcigarettes?\b|^smoke\b/.test(tag)));
      answer.unseen = answer.unseen.filter((tag) => !finished(list.exact(tag) || tag));
      // Glasses taken off and put back on are on.
      const narrated = wholeStory.replace(/"[^"\n]*(?:"|$)|“[^”\n]*(?:”|$)/gm, ' ').split(/(?<=[.!?])\s+|\n+/);
      for (const set of answer.states) set.items = set.items.filter(([garment, state]) => {
        if (state !== 'off') return true;
        const known = EYEWEAR.test(garment) && castMember(set.name);
        if (known && looksChange(known).eyes === 'off') return true;
        const thing = asPattern(garment.split(' ').pop());
        const last = narrated.filter((line) => new RegExp(`\\b${thing}\\b`, 'i').test(line)).pop() || '';
        if (!new RegExp(`\\b(?:put|pull|slip|push|slid)\\w* (?:[\\w'’]+ ){0,4}?${thing} (?:\\w+ )?(?:back )?on\\b(?! (?:it|them|top|the|an?|one|this|that|his|her|my|our|their)\\b)|\\b(?:put|pull|slip)\\w* (?:back )?on (?:[\\w'’]+ ){0,4}?${thing}\\b`, 'i').test(last) && !known) return true;
        const person = sameName(answer.people, set.name);
        const undone = new RegExp(`^(?:no|unworn|removing|holding) (?:\\w+ )?${thing}$|\\b${thing} (?:off|removed)$`, 'i');
        const eyes = /^(?:glasses|spectacles|sunglasses)$/i.test(garment);
        for (const group of [person, answer].filter(Boolean)) group.tags = group.tags.filter((tag) => !undone.test(tag) && !(eyes && /^(?:unworn|holding|removing) eyewear$/.test(tag)));
        return false;
      });
      if (finished('smoking')) answer.summary = answer.summary.replace(/,? (?:and|while)(?: \w+){0,2} (?:holding|smoking) a (?:lit )?cigarette/gi, '');
      if (inCar) {
        if (!answer.place.tags.some((tag) => /interior/.test(tag))) answer.place.tags.unshift('car interior');
        for (const group of [answer, ...answer.people, ...answer.shots]) group.tags = group.tags.filter((tag) => !CARLESS.test(tag));
        answer.details = answer.details.filter((tag) => !CARLESS.test(tag));
        if (!/\b(?:car|van|taxi|cab|truck|vehicle)\b/i.test(answer.summary)) answer.summary = `${answer.summary.trim()} The whole scene is ${answer.place.where || 'inside a car'}.`;
      }
      answer.tags = [...new Set([...answer.tags, ...answer.place.tags])];
      if (/\b(?:driving|passenger seat|at the wheel|(?:in|inside) (?:\S+ ){0,4}(?:car|van|taxi|cab|truck|train|bus|hatchback))\b/i.test(answer.now) && !/\b(?:running|on foot|outside)\b/i.test(answer.now)) {
        const settled = (tags) => tags.filter((tag) => !/^(?:outdoors|walking|running\b.*|chasing\b.*)$/.test(tag));
        for (const group of [answer, ...answer.people, ...answer.shots]) group.tags = settled(group.tags);
      }
      blocked = { yours: new Set(), fixed: false };
      childHere = cast.filter((person) => [person.name, person.name.split(' ')[0]].some((name) => name.length > 2 && !/^the$/i.test(name) && keyFits(name, answer.summary)));
      // With the player left out, a lone "a man" in the summary is usually them.
      const me = meBox.value.trim();
      const people = answer.people;
      const others = people.filter((person) => !isMe(person.name));
      if (view !== 'in' && me) {
        const myKind = ((castMember(me) || {}).set || {}).kind || ['boy', 'girl'].find((kind) => people.some((person) => isMe(person.name) && person.tags.includes(kind)));
        const word = { boy: 'man', girl: 'woman' }[myKind];
        const aboutMe = nameless(answer.now, people, 'the viewer');
        const stranger = word && new RegExp(`\\b(?:${word}|driver|stranger|guard|figure)\\b`, 'i').test(aboutMe.replace(/\bdriver(?:['’]s)?[- ](?:seat|side|door)\b/gi, ''));
        if (word && VIEWER.test(aboutMe) && !stranger && !others.some((person) => person.tags.includes(myKind)) && new RegExp(`\\b${word}\\b`, 'i').test(answer.summary)) {
          const [subject, owner, object] = myKind === 'boy' ? ['he', 'his', 'him'] : ['she', 'her', 'her'];
          answer.summary = answer.summary.replace(new RegExp(`\\b(?:an?|the) (?:\\w+ )?${word}(?: in (?:his|her) \\w+)?\\b`, 'gi'), 'the viewer');
          if (myKind === 'boy') answer.summary = answer.summary.replace(new RegExp(`\\b${owner}\\b`, 'gi'), 'the viewer\'s').replace(new RegExp(`\\b(?:${subject}|${object})\\b`, 'gi'), 'the viewer');
        }
      }
      answer.summary = nameless(answer.summary, people, 'the viewer').replace(/(^|[.!?]\s+)([a-z])/g, (all, before, letter) => before + letter.toUpperCase());
      for (const group of [answer, ...answer.shots, ...people]) group.tags = unlabel(group.tags, list);
      for (const key of ['tags', 'details']) answer[key] = namelessTags(answer[key], people, list);
      for (const shot of answer.shots.filter((item) => item.both)) shot.tags = shot.tags.map((tag) => (list.exact(tag) ? tag : nameless(tag, people, `the ${myWord()}`).replace(/\bviewer\b/gi, myWord()).replace(/^the /, '')));
      for (const shot of answer.shots.filter((item) => !item.both)) shot.tags = namelessTags(shot.tags, people, list).filter((tag) => view === 'in' || !/over[- ](?:the[- ]|his |her )?shoulder\b/.test(tag) || /looking/.test(tag));
      for (const shot of answer.shots) shot.face = namelessTags(unlabel(shot.face, list), people, list);
      for (const mood of answer.moods) mood.tags = namelessTags(unlabel(mood.tags, list), people, list);
      for (const shot of answer.shots) shot.tags = shot.both && view !== 'in' ? shotOfTwo(shot.tags, list) : shotAsTags(shot.tags, list);
      // NovelAI picks one shot for each picture, so a close-up that doesn't say who's in it can lose somebody.
      const tight = (shot) => shot.both && shot.tags.some((tag) => /^(?:(?:extreme )?close-?up|portrait|head and shoulders)$/.test(tag)) && !shot.tags.some((tag) => OF_TWO.test(tag));
      if (view !== 'in') {
        if (answer.shots.some((shot) => shot.both && !tight(shot))) answer.shots = answer.shots.filter((shot) => !tight(shot));
        for (const shot of answer.shots.filter((item) => item.both)) {
          if (tight(shot)) shot.tags = ['upper body', ...shot.tags.filter((tag) => !/^(?:(?:extreme )?close-?up|portrait|head and shoulders)$/.test(tag))];
          if (!shot.tags.some((tag) => OF_TWO.test(tag))) shot.tags.push('both of them in the frame');
        }
      }
      for (const person of people) person.tags = namelessTags(person.tags, people, list);
      // Anything the sentence says that no tag covers gets its tag.
      const said = new Set([...answer.tags, ...answer.details, ...people.flatMap((person) => person.tags)].map((tag) => list.exact(tag) || tag));
      const told = `${answer.now} ${answer.summary}`;
      const drawnPeople = view === 'in' ? people : others;
      let playerDoes = () => false;
      if (view !== 'in') {
        const his = notTheirs(owners, answer.unseen, list);
        const only = drawnPeople.length === 1 ? drawnPeople[0] : null;
        for (const person of drawnPeople) {
          for (const tag of [...person.tags, ...((sameName(answer.outfits, person.name) || {}).tags || [])]) if (his(tag, person)) keptOff.add(tag);
          person.tags = person.tags.filter((tag) => !his(tag, person));
          for (const set of [sameName(answer.outfits, person.name)]) if (set) set.tags = set.tags.filter((tag) => !his(tag, person));
          for (const set of [sameName(answer.states, person.name)]) if (set) set.items = set.items.filter(([garment, state]) => !his(garment, person) && !(state !== 'off' && his(state, person)));
        }
        answer.outfits = answer.outfits.filter((set) => set.tags.length);
        // What he has on, and nobody in the picture does, isn't for the picture's own tags.
        const worn = (tags) => tags.map((tag) => list.exact(tag) || tag);
        const onThem = drawnPeople.flatMap((person) => worn([...person.tags, ...((sameName(answer.outfits, person.name) || {}).tags || [])]));
        const onHim = worn(answer.unseen).filter((tag) => (CLOTHING.test(tag) || KINDS.some((kind) => kind.test(tag)) || /^(?:barefoot|(?:swim )?trunks|boxers|briefs|(?:male )?underwear)$/.test(tag)) && !onThem.includes(tag));
        for (const group of [answer, ...answer.shots.filter((shot) => !shot.both)]) group.tags = group.tags.filter((tag) => !onHim.includes(list.exact(tag) || tag));
        const busy = answer.unseen.filter((tag) => !KINDS.some((kind) => kind.test(tag)) && !GAZE.test(tag) && !isFace(tag)).map((tag) => list.exact(tag) || tag);
        const doing = (tag) => {
          const name = list.exact(tag) || tag;
          if (drawnPeople.some((person) => person.tags.some((own) => (list.exact(own) || own) === name))) return false;
          return busy.includes(name) || (/^\w+ing$/.test(name) && busy.some((item) => item.startsWith(`${name} `)));
        };
        const mine = playersPose(answer.summary, others, list);
        for (const group of [answer, ...answer.shots.filter((shot) => !shot.both)]) group.tags = group.tags.filter((tag) => !his(tag, only) && !doing(tag) && !mine(list.exact(tag) || tag));
        // His smirk, too, unless somebody who's drawn has one of their own.
        const same = (tags, name) => tags.some((tag) => (list.exact(tag) || tag) === name);
        const hisFaces = answer.unseen.filter(isFace).map((tag) => list.exact(tag) || tag)
          .filter((name) => !drawnPeople.some((person) => same(person.tags, name) || same((sameName(answer.moods, person.name) || { tags: [] }).tags, name)));
        answer.tags = answer.tags.filter((tag) => !hisFaces.includes(list.exact(tag) || tag));
        playerDoes = (tag) => doing(tag) || hisFaces.includes(tag);
      }
      if (view !== 'in') {
        const his = playersDeed(whoDid(scene, earlier.recent, drawnPeople), list);
        const book = (tag) => drawnPeople.some((person) => fixedLook(person, tag));
        const goes = (tag) => { if (book(tag) || !his(tag)) return false; keptOff.add(list.exact(tag) || tag); return true; };
        for (const group of [answer, ...drawnPeople, ...answer.moods.filter((mood) => !isMe(mood.name)), ...answer.shots.filter((shot) => !shot.both)]) group.tags = group.tags.filter((tag) => !goes(tag));
        for (const shot of answer.shots) shot.face = shot.face.filter((tag) => !goes(tag));
        const before = playerDoes;
        playerDoes = (tag) => before(tag) || his(tag);
      }
      // Nobody is barefoot in shoes.
      const shoes = KINDS.find((kind) => kind.test('boots'));
      const shod = (person) => {
        const { items = [] } = sameName(answer.states, person.name) || {};
        const on = [...person.tags, ...((sameName(answer.outfits, person.name) || {}).tags || [])].some((tag) => shoes.test(tag) && !/^(?:holding|carrying|unworn|no) /.test(tag));
        return on && !items.some(([garment, state]) => shoes.test(garment) && state === 'off');
      };
      for (const person of drawnPeople) if (shod(person)) person.tags = person.tags.filter((tag) => (list.exact(tag) || tag) !== 'barefoot');
      if (drawnPeople.length && drawnPeople.every(shod)) for (const group of [answer, ...answer.shots]) group.tags = group.tags.filter((tag) => (list.exact(tag) || tag) !== 'barefoot');
      const isAction = actionsIn(list);
      answer.summary = nameOwner(answer.summary);
      // "A black dress" in the summary would argue with the red dress in her own box.
      if (drawnPeople.length === 1) {
        const hers = [...((sameName(answer.outfits, drawnPeople[0].name) || {}).tags || []), ...drawnPeople[0].tags];
        const hues = 'black|white|gr[ae]y|blue|red|green|brown|yellow|pink|purple|orange|beige';
        const kind = ((castMember(drawnPeople[0].name) || {}).set || {}).kind || (hers.includes('boy') ? 'boy' : 'girl');
        const theirs = kind === 'boy' ? /^(?:man|boy|he|his)$/i : /^(?:woman|girl|she|her)$/i;
        answer.summary = answer.summary.replace(new RegExp(`\\b(${hues}) (\\w+)\\b`, 'gi'), (all, hue, head, at, text) => {
          const who = (text.slice(0, at).match(/\b(?:woman|girl|she|her|man|boy|he|his|viewer)\b/gi) || []).pop() || '';
          const own = hers.map((tag) => tag.match(new RegExp(`^(${hues}) ${asPattern(head)}$`, 'i'))).filter(Boolean).map((found) => found[1]);
          return new Set(own).size === 1 && own[0] !== hue.toLowerCase() && KINDS.some((garment) => garment.test(head)) && theirs.test(who) ? `${own[0]} ${head}` : all;
        });
      }
      const missed = tagsInside(answer.summary, list).filter((tag) => !isAction(tag) && !playerDoes(tag) && !props.includes(tag) && !EFFECT.test(tag) && !said.has(tag) && !FRAMING.test(tag) && !SOUR.test(tag) && !FACE.test(tag) && !GAZE.test(tag)).slice(0, 8);
      answer.tags.push(...missed);
      if (view !== 'in') {
        const mine = playersPose(answer.summary, others, list);
        answer.tags = answer.tags.filter((tag) => !mine(list.exact(tag) || tag));
      }
      stalePoses(answer, scene, list);
      giveOwners(answer, drawnPeople, list, told, playersOwn);
      giveFaces(answer, drawnPeople, list);
      for (const set of [...answer.outfits]) set.tags = namelessTags(set.tags, people, list);
      for (const set of answer.states) for (const item of set.items) if (item[1] !== 'off') item[1] = namelessTags([item[1]], people, list)[0] || item[0];
      // Nor may the shared tags or a shot bring back hair or glasses the story has changed.
      for (const person of drawnPeople) {
        const { strange } = looksChange(person);
        const other = (tag) => strange(list.exact(tag) || tag);
        for (const group of [person, sameName(answer.outfits, person.name), ...(drawnPeople.length === 1 ? [answer, ...answer.shots] : [])].filter(Boolean)) group.tags = group.tags.filter((tag) => !other(tag));
        if (drawnPeople.length === 1) answer.summary = answer.summary.replace(/\b(round|rectangular|square|oval) (?=(?:[\w-]+ )?(?:glasses|spectacles|eyewear))/gi, (all, shape) => (strange(`${shape.toLowerCase()} eyewear`) ? '' : all));
      }
      for (const person of drawnPeople.length === 1 ? drawnPeople : []) {
        const { hair, eyes, gone } = looksChange(person);
        const old = (tag) => gone.includes(tag) || (eyes === 'off' && EYEWEAR.test(tag)) || (hair && HAIRDO.test(tag) && !/\s\S+\s\S+\s/.test(tag));
        for (const group of [answer, ...answer.shots]) group.tags = group.tags.filter((tag) => !old(tag));
        if (gone.some((tag) => LOOSE_HAIR.test(tag))) answer.summary = answer.summary.replace(/\b(?:very )?long,? ((?:[a-z]+,? )?hair)\b/gi, '$1');
      }
      const main = checkTags([...new Set([...answer.tags, ...answer.details])], list);
      outfitNote = wentBack + keptOn;
      const polish = (person) => {
        const known = castMember(person.name);
        const { looks = [], clothes = [], avoid = [] } = (known && known.set) || {};
        const isSet = (tag) => looks.includes(tag) || clothes.includes(tag);
        // The model doesn't get to give them something they never have.
        const never = new Set(avoid.flatMap((tag) => [tag, list.exact(tag)]));
        const checked = checkTags(person.tags.filter((tag) => !isSet(tag) && !never.has(tag) && !never.has(list.exact(tag))), list, ageOf(person));
        const tags = person.tags.filter((tag) => isSet(tag));
        const worn = person.worn ? [...person.worn, ...checkTags(person.worn, list).tags] : [];
        return { name: person.name, from: person.from, bare: person.bare, altered: person.altered || [], state: person.state, worn, ...checked, tags: [...new Set([...checked.tags.filter((tag) => PEOPLE.test(tag)), ...tags, ...checked.tags])] };
      };
      // The player, for pictures of both of them: clothes and actions from the Unseen line, and nothing of the face.
      const shadowOf = (name) => {
        // He's in his socks and trunks, if he says he took the rest off.
        const lately = storyNow().split('\n').filter((line) => /^\s*~/.test(line)).join('\n').replace(/"[^"\n]*(?:"|$)/g, ' ');
        const stripped = /\b(?:t[ao]k(?:e|es|ing)|took) off (?:my|his|her)\b|\bundress|\bnothing (?:but|on)\b|\bstrip(?:s|ped)?\b/i.test(lately);
        const NEARLY = /^(?:shirtless|topless male|bare chest|trunks|boxers|boxer (?:shorts|briefs)|briefs|(?:male )?underwear)$/;
        const left = stripped ? answer.unseen.filter((tag) => NEARLY.test(tag)) : [];
        const garments = answer.unseen.filter((tag) => left.includes(tag) || CLOTHING.test(tag) || KINDS.some((kind) => kind.test(tag)));
        // "Suit", when the story never said so, is a guess, and what the lorebook gives him beats it.
        const book = ((castMember(name) || {}).set || {}).clothes || [];
        const dressed = book.length ? garments.filter((tag) => left.includes(tag) || new RegExp(`\\b${asPattern(plainWords(tag).split(' ').pop().replace(/s$/, '')).replace(/^necktie$/, '(?:neck)?tie')}`, 'i').test(plainWords(storyNow()))) : garments;
        const doing = answer.unseen.filter((tag) => !garments.includes(tag) && !GAZE.test(tag) && !isFace(tag) && !PEOPLE.test(tag)
          && !/^(?:adult|tall|short|slim|slender|skinny|muscular)$|\b(?:hair|eyes|eyebrows|skin|beard|stubble|freckles|glasses|build|eye contact|years?[- ]old)\b/.test(tag)).slice(0, 4);
        const person = polish(applySet(applyOutfit({ name, tags: doing }, dressed.length ? [{ name, from: 'story', tags: [...new Set(dressed.flatMap((tag) => {
          const own = list.exact(tag) || tag;
          const usual = book.filter((item) => item.endsWith(` ${own}`)); // a plain "necktie" is his own one
          return tag === 'trunks' ? 'boxers' : tag === 'bare chest' ? 'topless male' : usual.length ? usual : own;
        }))] }] : [], answer.states)));
        // Once he's dressed, what he slept in is under it, or off.
        const has = (test) => person.worn.some((tag) => test.test(tag));
        const gone = (tag) => (has(/\b(?:pants|trousers|jeans|shorts|suit|tuxedo|overalls|jumpsuit)$/) && (/^(?:trunks|boxers|boxer (?:shorts|briefs)|briefs|(?:male )?underwear)$/.test(tag) || (tag === 'socks' && has(/\b(?:shoes|boots|footwear|sneakers|loafers)$/))))
          || (has(/\b(?:shirt|sweater|hoodie|suit|tuxedo)$/) && /^(?:shirtless|topless male|bare chest)$/.test(tag));
        return { ...person, shadow: true, told: !!dressed.length, worn: person.worn.filter((tag) => !gone(tag)), tags: [...person.tags.filter((tag) => (!FACIAL.test(tag) || CHIN.test(tag)) && !gone(tag)), 'facing away', 'head out of frame'] };
      };
      draft = {
        ...main,
        me: view !== 'in' && castMember(me) ? shadowOf(castMember(me).name) : null,
        shots: answer.shots.map((shot) => ({ ...shot, hides: [...new Set([...shot.hides, ...checkTags(shot.hides, list).tags])] })),
        spot: checkTags(namelessTags(answer.place.tags, people, list), list).tags,
        places: answer.places,
        shotAt: 0,
        contact,
        settled: nameless(answer.now, answer.people, 'the viewer'),
        shotView: '',
        faint: checkTags(answer.details, list).tags,
        people: answer.people.map((person) => applySet(applyOutfit(person, answer.outfits, answer.states))).map(polish),
      };
      // Last look, whatever road a tag came in by: nothing of his stays on anybody else.
      const notHers = notTheirs(owners, answer.unseen, list);
      for (const person of draft.people) {
        if (isMe(person.name)) continue;
        const wrong = (tag) => notHers(tag, person);
        for (const tag of [...person.tags, ...person.worn].filter(wrong)) keptOff.add(tag);
        for (const key of ['tags', 'worn', 'left']) person[key] = person[key].filter((tag) => !wrong(tag));
        person.loose = person.loose.filter((item) => !wrong(item.tag)).map((item) => (item.near && wrong(item.near) ? { ...item, near: null } : item));
      }
      for (const person of draft.people.filter((other) => !isMe(other.name))) {
        const under = underneath(person);
        const theirs = (tag) => wornBy(person).includes(tag) || under(tag);
        draft.tags = draft.tags.filter((tag) => !theirs(tag));
        draft.loose = draft.loose.filter((item) => !theirs(item.tag));
        for (const shot of draft.shots) shot.tags = shot.tags.filter((tag) => !under(tag));
      }
      // The player is out of these, so "man in profile on the right" would draw a stranger.
      if (view !== 'in' && drawnPeople.length === 1) {
        const mine = ((castMember(me) || {}).set || {}).kind || '';
        const word = { boy: /\b(?:man|men|boy|guy|couple|both|two (?:people|figures))\b/i, girl: /\b(?:woman|women|girl|lady|couple|both|two (?:people|figures))\b/i }[mine];
        if (word && !drawnPeople[0].tags.includes(mine)) for (const shot of draft.shots.filter((item) => !item.both)) shot.tags = shot.tags.filter((tag) => !word.test(tag) && !FACING.test(tag));
      }
      if (drawnPeople.length === 1 && draft.people.length === 1) {
        const [person] = draft.people;
        const stray = (noun) => { const kind = kindOf(plainWords(noun)); return !person.tags.some((tag) => kind.test(tag)); };
        if (person.tags.some((tag) => GARMENT.test(tag))) {
          const under = underneath(person);
          const noun = (tag) => tag.split(' ').pop();
          const seen = person.tags.filter((tag) => !under(tag)).map(noun);
          const lost = person.tags.filter((tag) => under(tag) && !/^bare /.test(tag)).map(noun).filter((word) => !seen.includes(word));
          answer.summary = undress(answer.summary, stray, person.tags.includes('boy'), (word) => lost.includes(word));
          const story = plainWords(storyNow());
          draft.tags = draft.tags.filter((tag) => !(OVER.test(tag) && stray(tag.split(' ').pop()) && !new RegExp(`\\b${asPattern(tag.split(' ').pop())}`, 'i').test(story)));
        }
      }
      // "A woman in black pants", when she's in a skirt, would put both on her.
      for (const [kind, word, she] of [['girl', 'woman', 'woman|girl|she|her'], ['boy', 'man', 'man|boy|he|his']]) {
        const known = draft.people.filter((person) => person.tags.includes(kind));
        if (known.length !== 1 || (answer.summary.match(new RegExp(`\\b${word}\\b`, 'gi')) || []).length > 1) continue;
        const LEGS = '(?:pants|trousers|jeans|skirt|shorts)';
        const own = known[0].tags.filter((tag) => new RegExp(`\\b${LEGS}$`).test(tag) && !/^(?:no|unworn|holding) /.test(tag)).sort((a, b) => b.length - a.length)[0];
        if (!own) continue;
        answer.summary = answer.summary.replace(new RegExp(`\\b(?:(an? ))?((?:[a-z]+ )?${LEGS})\\b`, 'gi'), (all, a, tag, at, text) => {
          const who = (text.slice(0, at).match(/\b(?:woman|girl|she|her|man|boy|he|his|viewer)\b/gi) || []).pop() || '';
          const before = (tag.match(/^(?:and|in|with|wearing|or|over|under|the|her|his)(?= )/i) || [''])[0];
          if (!new RegExp(`^(?:${she})$`, 'i').test(who) || known[0].tags.some((other) => kindOf(plainWords(tag)).test(other))) return all;
          return `${before ? `${before} ` : ''}${/skirt$/.test(own) && !/^(?:the|her|his)$/i.test(before) ? 'a ' : ''}${own}`;
        });
      }
      summaryBox.value = answer.summary;
      memory.textContent = `${answer.place.where ? `Where: ${answer.place.where}\n` : ''}${answer.now ? `Drawing now: ${answer.now}\n` : ''}NovelAI read about ${readWords.toLocaleString('en')} words.${answer.earlier ? ` From earlier it kept: ${answer.earlier}` : ' It found nothing else from earlier to add.'}`;
      const why = { story: 'from the story', occasion: 'guessed from the occasion', everyday: 'everyday clothes', kept: 'saved outfit, still on' };
      for (const person of draft.people) if (person.from && !(view !== 'in' && isMe(person.name))) memory.textContent += `\n${person.name}: ${why[person.from]}.${person.state ? ` Changed: ${person.state}.` : ''}`;
      if (keptOff.size) memory.textContent += `\nKept off, because it's yours: ${[...keptOff].join(', ')}.`;
      memory.textContent += outfitNote + movedOnNote;
      folds.notes.hint(answer.now);
      if (blocked.yours.size) memory.textContent += `\nLeft out by your rules: ${[...blocked.yours].join(', ')}.`;
      // Faces belong to the people, not to the whole picture.
      if (draft.people.length) draft.tags = draft.tags.filter((tag) => !SOUR.test(tag));
      draft.people.forEach(oneSour);
      draft.fullSummary = summaryBox.value;
      applyView(view !== 'auto' ? view : answer.view || (VIEWER.test(answer.summary) ? 'pov' : randomView()));
      shotBox.value = '';
      shotWhy.textContent = '';
      // Somebody every one of these shots keeps out of frame isn't in the picture. One tap puts them back.
      const hidden = [];
      if (framing() === 'scene' && view !== 'in') for (const person of [...draft.people]) {
        const shots = shotsFor(draft.view);
        const named = new RegExp(`^(?:the )?${asPattern(person.name.split(' ')[0])}\\b(?!['’]s)`, 'i');
        if (person.shadow || handOut().has(person.name) || !shots.length || !shots.every((shot) => shot.hides.some((tag) => named.test(tag)))) continue;
        const count = draft.people.length;
        leaveOut(person);
        if (draft.people.length < count) hidden.push(person.name);
      }
      for (const person of [...draft.people]) if (handOut().has(person.name)) leaveOut(person);
      if (framing() !== 'off') { draft.shotView = ''; nextShot(); }
      say('Here\'s your draft. Change anything you like, then send it.');
      if (keptOff.size) status.textContent += ` Kept off, because it's yours: ${[...keptOff].join(', ')}.`;
      if (hidden.length) status.textContent += ` Left out, because every shot hides them: ${hidden.join(', ')}. Tap the name to put them back.`;
      status.textContent += clothesWarning();
      showDraft();
      body.scrollTop = 0;
    } catch (error) {
      if (run === draftRun) say(error.message);
    } finally {
      if (run === draftRun) draftButton.disabled = false;
    }
  };
  // With the panel left open, the story may have moved on underneath it.
  const freshen = () => {
    if (!chosen || chosen.name === 'Highlighted' || sceneBox.value !== tidy(chosen.text, speechBox.checked)) return; // his own words stay
    const { name, text } = chosen;
    prepare();
    choose(choices.find((item) => item.name === name) || choices.find((item) => item.name !== 'Highlighted') || { name, text });
  };
  on(draftButton, 'click', () => { freshen(); makeDraft(); });
  on(summaryBox, 'input', showSize);
  on(shotBox, 'input', showSize);
  on(shotButton, 'click', () => { nextShot(); showSize(); });
  on(meBox, 'input', () => store('me', meBox.value));
  on(meMode, 'change', () => store('meMode', meMode.value));
  on(readBox, 'change', () => store('read', readBox.value));
  on(mixBox, 'change', () => { store('mix', mixBox.checked); if (draft && draft.shotView) { draft.shotView = ''; nextShot(); } showSize(); });
  on(autoBox, 'change', () => store('auto', autoBox.checked));
  on(genBox, 'change', () => store('generate', genBox.checked));
  on(banBox, 'input', () => store('ban', banBox.value));
  on(instructionBox, 'input', () => store('instruction', instructionBox.value));
  on(frameMode, 'change', () => store('framing', frameMode.value));
  on(keepOutBox, 'input', () => { store('keepOut', keepOutBox.value); showSize(); });
  on(pushBox, 'input', () => { store('push', pushBox.value); showSize(); });
  const looksBox = weightRow('Strength of looks (1 is normal)', '0.3', '1.5');
  const shotPushBox = weightRow('Emphasis on the shot (1 is none)', '1', '2');
  on(looksBox, 'input', () => { store('looksPush', looksBox.value); showSize(); });
  on(shotPushBox, 'input', () => { store('shotPush', shotPushBox.value); showSize(); });

  // Everything the panel needs, read fresh from the page.
  const prepare = () => {
    checkStory();
    const editor = storyEditor();
    const text = editor ? readEditor(editor) : '';
    const marked = highlighted();
    pageBook = [];
    try {
      const book = editor && findLorebook(editor);
      if (book) pageBook = readLorebook(book.entries);
      if (pageBook.length) store(bookKey(), pageBook); // for when a freshly loaded page can't be read yet
    } catch (error) { /* the Lorebook button still works */ }
    show(bookButton, pageBook.length ? 'none' : '');
    const passage = tracker && text ? lastPassage(text, tracker.find(text)) : null;
    choices = [];
    if (marked) choices.push({ name: 'Highlighted', text: marked, note: 'Using the text you highlighted.' });
    if (passage) choices.push({ name: 'Last passage', text: passage, note: 'Using the last thing NovelAI wrote.' });
    if (text.trim()) {
      choices.push({
        name: 'Story ending',
        text: storyEnding(text),
        note: passage ? 'Using the end of the story.' : 'I didn\'t see NovelAI write the latest part, so this is the end of the story.',
      });
    }
    speechBox.checked = load('dropSpeech', true);
    showStyle();
    meBox.value = load('me', 'Ryan');
    meMode.value = load('meMode', 'auto');
    readBox.value = load('read', '48000');
    mixBox.checked = load('mix', true);
    autoBox.checked = load('auto', true);
    genBox.checked = load('generate', true);
    banBox.value = load('ban', '');
    instructionBox.value = load('instruction', '');
    frameMode.value = load('framing', load('shuffle', true) ? 'scene' : 'off');
    keepOutBox.value = load('keepOut', '');
    pushBox.value = load('push', '1.3');
    looksBox.value = load('looksPush', '1');
    shotPushBox.value = load('shotPush', '1.5');
    choose(choices[0] || null);
  };
  // What would be drawn if he asked now: the last passage, or the story's ending.
  const passageNow = () => {
    const editor = storyEditor();
    const text = editor ? readEditor(editor) : '';
    const passage = tracker && text ? lastPassage(text, tracker.find(text)) : null;
    const scene = passage || (text.trim() && storyEnding(text));
    return scene ? `${address()} ${squash(scene)}` : '';
  };
  let tickTrouble = ''; // which part of the once-a-second check went wrong, if any
  let readyFor = ''; // the passage an automatic draft was made for
  const busyDrafting = () => draftButton.disabled;
  const loopOn = () => DESKTOP && load('loop', false) && !!load('token', '');
  const autoOn = () => (load('auto', true) || loopOn()) && !!load('token', '');
  const editing = () => !!root.activeElement && /^(?:INPUT|TEXTAREA|SELECT)$/.test(root.activeElement.tagName);
  const draftNow = async (passage) => {
    autoDue = false;
    readyFor = passage;
    readyAt = Date.now();
    const drafting = makeDraft(true);
    showOpener();
    await drafting;
    showOpener();
  };
  let tries = 0; // failed goes at drafting the newest passage by itself
  let triedFor = '';
  let retryAt = 0;
  let autoNote = ''; // why the last one didn't happen, for Copy details
  const autoDraft = async () => {
    if (!onStory()) return;
    // With automatic pictures on, an open panel beside the story only holds things up while he's changing something in it.
    const shut = sheet.style.display === 'none' || (loopOn() && !editing());
    // Taking the passage back or getting a new one makes the waiting draft stale.
    if (readyFor && shut && writtenAt > readyAt && passageNow() !== readyFor) {
      readyFor = '';
      if (busyDrafting() && inFlight && inFlight.abort) inFlight.abort();
      clearDraft();
    }
    showOpener();
    if (!autoDue || !settled() || Date.now() < retryAt) return;
    if (!autoOn()) { autoDue = false; return; }
    // With the panel open it only steps in when nothing is drafted yet. Otherwise it waits for the panel to close.
    if (!shut && (draft || busyDrafting() || (chosen && chosen.name === 'Highlighted'))) return;
    const passage = passageNow();
    if (!passage || (passage === readyFor && (draft || busyDrafting()))) { autoDue = false; return; }
    prepare();
    if (chosen && chosen.name === 'Highlighted') choose(choices[1] || null);
    if (!sceneBox.value) {
      autoDue = false;
      autoNote = 'nothing left to draw';
      if (shut) showNotice(`No picture drafted. ${status.textContent}`);
      return;
    }
    await draftNow(passage);
    if (draft) {
      autoNote = 'worked';
      tries = 0;
      if (loopOn() && isCurrent() && passageNow() === passage && !editing()) await send(true);
      return;
    }
    if (busyDrafting() || autoDue || readyFor !== passage) return; // something newer took over
    // It failed. Four more goes, soon and then further apart, then say so, instead of leaving him waiting for nothing.
    tries = triedFor === passage ? tries + 1 : 1;
    triedFor = passage;
    autoNote = `failed ${tries} times`;
    if (tries < 5 && !/token|subscription/i.test(status.textContent)) {
      autoDue = true;
      retryAt = Date.now() + tries * 3000;
    } else if (sheet.style.display === 'none') showNotice(`The picture didn't draft by itself. ${status.textContent}`);
  };
  let readyAt = 0;
  const openSheet = () => {
    checkStory();
    // A draft that's ready, or on its way, for the newest passage is kept.
    const kept = readyFor && !highlighted() && (draft || busyDrafting()) && passageNow() === readyFor;
    if (!kept) { readyFor = ''; prepare(); }
    show(newTabButton, 'none');
    show(sheet, 'flex');
    show(opener, 'none');
    showSize();
    body.scrollTop = 0;
    // Nothing waiting, so start now instead of making him press Draft. If NovelAI is still writing, autoDraft starts it afterwards.
    if (!kept && autoOn() && sceneBox.value && settled()) draftNow(highlighted() ? '' : passageNow());
  };
  const closeSheet = () => {
    show(sheet, 'none');
    showOpener();
  };
  const showOpener = () => {
    show(opener, onStory() && sheet.style.display === 'none' ? 'flex' : 'none');
    const state = sending ? 'sending' : draftButton.disabled ? 'drafting' : isCurrent() ? 'ready' : 'none';
    // The bright ring means it's drafting, sending or about to try again. The dotted one means it's
    // waiting for NovelAI to finish, and a draft follows by itself.
    const due = autoDue && autoOn();
    const working = state === 'drafting' || state === 'sending' || (due && Date.now() < retryAt);
    const waiting = due && !working;
    show(ring, working ? 'block' : 'none');
    show(waitRing, waiting ? 'block' : 'none');
    const strength = state === 'none' && !working && !waiting ? '.6' : '1';
    pictureButton.style.opacity = strength;
    if (pictureButton.dataset.state !== state) {
      pictureButton.dataset.state = state;
      pictureButton.style.cssText = `${ROUND}opacity:${strength};${state === 'ready' ? `background:${BUTTON_COLOUR};color:${BUTTON_TEXT};` : DARK}`;
      pictureButton.setAttribute('aria-label', { ready: 'Make the picture', drafting: 'Drafting', sending: 'Sending', none: 'Draft a prompt' }[state]);
    }
    const loop = loopOn();
    if (loopButton.dataset.on !== `${loop}`) {
      loopButton.dataset.on = loop;
      loopButton.style.cssText = `${ROUND}${loop ? `background:${BUTTON_COLOUR};color:${BUTTON_TEXT};` : `${DARK}opacity:.6;`}`;
      loopButton.title = loop ? 'Automatic pictures are on: one for each new passage' : 'Automatic pictures are off';
      loopButton.setAttribute('aria-label', 'Automatic pictures');
      loopButton.setAttribute('aria-pressed', `${loop}`);
    }
    if (DESKTOP) pictureCover.title = { ready: 'Make the picture', drafting: 'Drafting...', sending: 'Sending...', none: waiting ? 'Waiting for NovelAI to finish. Click to draft now' : 'Draft a prompt' }[state];
    if (DESKTOP && state === 'ready') pictureCover.title += '. Right-click to open the image page in Split View';
    show(gearDot, draft && clothesWarning() ? '' : 'none');
  };

  let drag = null;
  // False once the story has moved on, so the round button can't send an old scene.
  // Words he typed or pasted himself count too, once there's enough of them to change the scene.
  const movedOn = () => seenText !== draftedText && squash(seenText).length - squash(draftedText).length > MAX_TYPED && passageNow() !== draftedPassage;
  const isCurrent = () => !!draft && writtenAt <= draftedAt && !movedOn();
  let sending = false;
  // The Picture button floats near the top right, in the first gap that isn't
  // over something tappable. Once dragged, it stays where it was put.
  const TAPPABLE = 'button, a, input, select, textarea, label, summary, [role="button"], [role="tab"], [role="menuitem"], [role="combobox"], [role="switch"], [role="slider"]';
  const clearAt = (left, top, width, height) => {
    for (let y = top - 4; y <= top + height + 4; y += 8) {
      for (let x = left - 4; x <= left + width + 4; x += 8) {
        const under = document.elementFromPoint(Math.min(Math.max(0, x), innerWidth - 1), Math.max(0, y));
        if (under && (under.closest(TAPPABLE) || getComputedStyle(under).cursor === 'pointer')) return false;
      }
    }
    return true;
  };
  const putOpener = (left, top) => {
    opener.style.right = 'auto';
    opener.style.left = `${Math.min(Math.max(0, left), innerWidth - opener.offsetWidth)}px`;
    opener.style.top = `${Math.min(Math.max(0, top), innerHeight - opener.offsetHeight)}px`;
  };
  const placeOpener = () => {
    if (drag || !opener.offsetWidth) return;
    const { offsetWidth: width, offsetHeight: height } = opener;
    const saved = load('openerAt', null);
    if (saved) {
      putOpener(innerWidth - width - saved.right, saved.top);
      return;
    }
    const now = opener.getBoundingClientRect();
    opener.style.visibility = 'hidden'; // so it doesn't find itself
    let spot = null;
    if (now.right <= innerWidth && clearAt(now.left, now.top, width, height)) spot = [now.left, now.top];
    for (let top = 8; !spot && top < innerHeight / 2; top += 8) {
      for (let right = 12; !spot && right <= Math.min(innerWidth / 2, innerWidth - width); right += 16) {
        if (clearAt(innerWidth - width - right, top, width, height)) spot = [innerWidth - width - right, top];
      }
    }
    opener.style.visibility = '';
    if (spot) putOpener(...spot);
  };

  // Tap either one, or drag them out of the way.
  let draggedAt = 0;
  on(opener, 'pointerdown', (event) => {
    const box = opener.getBoundingClientRect();
    drag = { dx: event.clientX - box.left, dy: event.clientY - box.top, x: event.clientX, y: event.clientY, moved: false };
  });
  on(opener, 'pointermove', (event) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 8) {
      drag.moved = true;
      opener.setPointerCapture(event.pointerId);
    }
    if (drag.moved) putOpener(event.clientX - drag.dx, event.clientY - drag.dy);
  });
  const letGo = () => {
    if (drag && drag.moved) {
      const box = opener.getBoundingClientRect();
      store('openerAt', { right: innerWidth - box.right, top: box.top });
      draggedAt = Date.now();
    }
    drag = null;
  };
  on(opener, 'pointerup', letGo);
  on(opener, 'pointercancel', letGo);
  const justDragged = () => Date.now() - draggedAt < 400;
  let touchedAt = 0;
  on(page, 'pointerdown', () => { touchedAt = Date.now(); });
  const hideKeyboard = () => {
    parking.focus({ preventScroll: true });
    parking.blur();
  };
  // It waits its turn, so highlighted text is read before focus moves.
  const tuckKeyboard = () => {
    if (DESKTOP || justDragged()) return;
    const tappedAt = Date.now();
    setTimeout(hideKeyboard, 0);
    // The story page may grab focus back by itself. If he has tapped again since, he wants to type.
    setTimeout(() => {
      const el = page.activeElement;
      if (touchedAt <= tappedAt && el && el.closest(EDITOR)) hideKeyboard();
    }, 400);
  };
  for (const button of [gearButton, pictureButton, draftButton, sendButton]) on(button, 'click', tuckKeyboard);
  on(gearButton, 'click', () => { if (!justDragged()) openSheet(); });
  on(pictureButton, 'click', async () => {
    if (justDragged() || sending || draftButton.disabled) return;
    if (isCurrent()) { send(); return; }
    if (!load('token', '')) { openSheet(); return; }
    prepare();
    if (!sceneBox.value) { openSheet(); return; }
    const drafting = draftNow(highlighted() ? '' : passageNow());
    showOpener(); // the once-a-second refresh would leave the tap looking ignored
    await drafting;
    if (!draft && sheet.style.display === 'none') showNotice(status.textContent); // why there's no draft
  });

  on(loopButton, 'click', () => {
    if (justDragged()) return;
    if (!load('token', '')) { openSheet(); return; }
    store('loop', !load('loop', false));
    showOpener();
    showNotice(loopOn()
      ? 'Automatic pictures are on. Each new passage gets one picture in the image tab beside this one, and only while Generate is free.'
      : 'Automatic pictures are off. Tap the picture button when you want one.');
    hideSoon(7000);
  });

  on(closeButton, 'click', closeSheet);
  on(caret, 'click', closeSheet);
  on(sceneBox, 'input', showSize);
  on(artistPick, 'change', () => pickArtist(artistPick.value));
  on(artistRemove, 'click', () => {
    storeOwn('artists', loadOwn('artists', ARTISTS).filter((name) => name !== artistPick.value));
    pickArtist('');
  });
  on(artistAdd, 'click', addArtist);
  on(artistNew, 'keydown', (event) => { if (event.key === 'Enter') addArtist(); });
  on(styleBox, 'input', () => { storeOwn('style', styleBox.value); showSize(); });
  on(speechBox, 'change', () => { store('dropSpeech', speechBox.checked); choose(chosen); });
  on(copyButton, 'click', () => {
    if (stopYoung()) return;
    copyText(promptText());
    rememberOutfits();
    say('Copied.');
  });

  // Sizes and positions only, never story text.
  on(detailsButton, 'click', () => {
    const editor = storyEditor();
    const text = editor ? readEditor(editor) : '';
    const all = [...document.querySelectorAll(EDITOR)];
    const lines = text.split('\n');
    copyText([
      `Story to image ${VERSION}`,
      `Using: ${chosen ? chosen.name : 'nothing'}, ${chosen ? chosen.text.length : 0} characters, ${sceneBox.value.length} after tidying`,
      `Editors: ${all.length} (${all.map((el) => el.textContent.length).join(', ')}), restarts ${restarts}`,
      `Story: ${text.length} characters, ${lines.length} paragraphs, ${editor ? editor.children.length : 0} on page`,
      `Last paragraphs: ${lines.slice(-6).map((line) => line.length).join(', ')}`,
      `Action lines: ${lines.filter((line) => /^\s*>/.test(line)).length}`,
      `Passage: ${tracker ? tracker.describe(text) : 'not tracking'}`,
      `Draft: ${draftLog}, ${draft ? `${draft.tags.length} kept, ${draft.loose.length} as written, ${draft.left.length} left out, ${draft.people.map((person) => `${person.tags.length}+${person.left.length}`).join(' ') || 'no characters'}` : 'not shown'}, story read ${lastRead}, tag list ${tagList ? tagList.size : 'not used yet'}`,
      `Lorebook: ${pageBook.length ? 'page' : 'file'}, ${cast.length} characters, ${cast.filter((person) => person.on).length} in scene`,
      `Automatic: ${autoOn() ? 'on' : 'off'}, ${autoDue ? 'due' : 'not due'}, ${readyFor ? 'has a draft' : 'no draft'}, automatic pictures ${loopOn() ? 'on' : 'off'}, editor swapped ${restarts} times, last: ${autoNote || 'none yet'}, trouble: ${tickTrouble || 'none'}`,
      `Changes: ${history.join(', ') || 'none seen'}`,
    ].join('\n'));
    say('Details copied. They hold sizes only, none of your story.');
  });

  // ---- Test report ----
  // Everything needed to replay a draft somewhere else, in one file. It is saved to his own computer and
  // sent nowhere. The token is never put in, and is taken out again if it turns up inside anything else.
  const settingsNow = () => Object.fromEntries(['style', 'artist', 'artists', 'me', 'meMode', 'read', 'mix', 'auto', 'generate', 'ban', 'instruction', 'framing', 'shuffle', 'keepOut', 'push', 'looksPush', 'shotPush', 'dropSpeech', 'loop'].map((key) => [key, /^(?:style|artists?)$/.test(key) ? loadOwn(key, key === 'artists' ? ARTISTS : '') : load(key, null)]));
  const lorebookNow = (editor) => {
    try {
      const book = findLorebook(editor);
      if (!book) return null;
      const names = Object.fromEntries([...book.categories].map((item) => [String(item.id), String(item.name)]));
      return [...book.entries].map((entry) => ({
        displayName: String(entry.displayName || ''), category: names[String(entry.category)] || '', text: String(entry.text || ''),
        keys: [...(entry.keys || [])].map(String), enabled: entry.enabled !== false, forceActivation: !!entry.forceActivation,
      }));
    } catch (error) { return null; }
  };
  const askPicture = async () => {
    const id = `${Date.now()}-${Math.random()}`;
    store('picture', null);
    store('wantPicture', { id, at: Date.now() });
    const found = await until(() => { const got = load('picture', null); return got && got.id === id && got; }, 4000);
    store('wantPicture', null);
    store('picture', null);
    return found;
  };
  let sureAt = 0;
  on(resetButton, 'click', () => {
    if (Date.now() - sureAt > 6000) {
      sureAt = Date.now();
      resetButton.textContent = 'Sure? Press again';
      setTimeout(() => { resetButton.textContent = RESET; }, 6000);
      return;
    }
    sureAt = 0;
    resetButton.textContent = RESET;
    for (const key of [outfitKey(), outfitAtKey(), dayKey()]) store(key, {});
    GM_setValue(outfitFromKey(), {});
    GM_setValue(lookKey(), {});
    GM_setValue(placeKey(), null);
    for (const key of [pastKey(), shownKey()]) GM_setValue(key, []);
    lastFraming = '';
    lastView = '';
    clearDraft();
    say('Reset. Clothes, places and earlier pictures are forgotten for this story. Press Draft prompt to start again from the story and the lorebook.');
  });
  on(reportButton, 'click', async () => {
    reportButton.disabled = true;
    try {
      say('Gathering everything up...');
      const editor = storyEditor();
      const image = await askPicture();
      const report = {
        what: 'Story to image test report', version: VERSION, updatesItself: canRun, made: new Date().toISOString(),
        story: editor ? readEditor(editor) : '',
        passage: chosen ? { name: chosen.name, text: chosen.text } : null,
        lorebook: lorebookNow(editor),
        peopleRead: cast,
        settings: settingsNow(),
        savedOutfits: load(outfitKey(), {}), savedOutfitsAt: load(outfitAtKey(), {}), ages: load(ageKey(), {}), shownBefore: shownBefore(),
        times: timesNow(),
        model: lastAsk, draft,
        promptNow: draft ? { ...boxes(), text: promptText(), check: lorebookCheck() } : null,
        lastSent,
        imagePage: image ? image.page : null,
        picture: image ? image.data : null,
      };
      const token = load('token', '');
      let text = JSON.stringify(report, null, 1);
      if (token) text = text.split(token).join('[token removed]');
      text = text.replace(/pst-[A-Za-z0-9]{10,}/g, '[token removed]');
      const link = make('a', 'display:none;');
      link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const now = new Date();
      const two = (number) => String(number).padStart(2, '0');
      link.download = `story-to-image-report-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.json`;
      page.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      const missing = [!lastAsk && 'the text model\'s reply, so tap Draft prompt first next time', !report.lorebook && 'the lorebook', !report.picture && 'the picture'].filter(Boolean);
      say(`Saved to your downloads. It holds your story and lorebook, but not your token.${missing.length ? ` I couldn't get ${missing.join(', or ')}.` : ''}`);
    } catch (error) {
      say(`I couldn't make the report (${error && error.name}).`);
    } finally {
      reportButton.disabled = false;
    }
  });
  // The image tab's half: the biggest picture on show, shrunk, and what's in the prompt boxes.
  GM_addValueChangeListener('wantPicture', async (name, before, want) => {
    if (!onImage() || !want || Date.now() - want.at > 10000) return;
    let data = null;
    try {
      const size = (el) => { const box = el.getBoundingClientRect(); return box.width * box.height; };
      const [best] = [...page.querySelectorAll('img, canvas')].filter((el) => (el.naturalWidth || el.width) >= 256 && isVisible(el) && (el.tagName === 'CANVAS' || /^(?:blob|data):/.test(el.src))).sort((a, b) => size(b) - size(a));
      if (best) {
        const [width, height] = [best.naturalWidth || best.width, best.naturalHeight || best.height];
        const scale = Math.min(1, 1216 / Math.max(width, height));
        const copy = page.createElement('canvas');
        copy.width = Math.round(width * scale);
        copy.height = Math.round(height * scale);
        copy.getContext('2d').drawImage(best, 0, 0, copy.width, copy.height);
        data = copy.toDataURL('image/jpeg', 0.85);
      }
    } catch (error) { /* a picture the page won't let go of */ }
    store('picture', { id: want.id, data, page: look() });
  });

  // ---- Handing over to the image page ----
  // Left where only an image page that has just opened looks, so it can't surprise one opened later.
  const leaveDraft = () => {
    if (!isCurrent() || stopYoung()) return;
    rememberOutfits();
    leftId = `${Date.now()}-${Math.random()}`;
    store('left', { id: leftId, style: styleText(), ...boxes(), text: promptText(), at: Date.now() });
  };
  let leftId = '';
  let lateId = ''; // the one nobody seemed to answer
  GM_addValueChangeListener('seen', (name, before, seen) => { if (seen && !seen.old && (seen.id === leftId || seen.id === lateId)) { toldNoTab = false; hideNotice(); } });
  const offerSplit = (message) => {
    const link = imageLink(`${NOTICE_BUTTON}display:block;text-align:center;text-decoration:none;cursor:pointer;`, 'Image page');
    on(link, 'click', leaveDraft);
    showNotice(message);
    notice.children[0].after(link, make('div', `font-size:${DESKTOP ? 11 : 13}px;line-height:1.4;`, 'Right-click it and choose Open Link in Split View. The picture then makes itself. A plain click opens an ordinary tab.'));
    placeNotice();
  };
  let lastSent = null;
  let toldNoTab = false; // once is enough while he sorts it out
  const send = async (byItself) => {
    const auto = byItself === true; // a click passes its event here
    if (!(draft ? draft.tags.length || summaryBox.value.trim() : sceneBox.value.trim())) {
      say('There\'s nothing to send yet.');
      return;
    }
    if (sending || stopYoung()) return;
    sending = true;
    readySend(true);
    showOpener();
    rememberOutfits();
    const id = `${Date.now()}-${Math.random()}`;
    lastSent = { at: Date.now(), ...boxes(), text: promptText() };
    store('sending', { id, auto, style: styleText(), ...boxes(), text: promptText(), at: Date.now() });
    say('Looking for your image tab...');
    clock({ sent: lastSent.at, id });
    // Only an old tab has answered so far. An up-to-date one in the background can be slower.
    const readyTab = () => { const tab = load('ready', null); return tab && tab.id === id ? tab : null; };
    for (let i = 0; i < 10 && !readyTab(); i += 1) await wait(100);
    for (let i = 0; i < 6 && !readyTab() && (load('seen', '') || {}).old && load('seen', '').id === id; i += 1) await wait(250);
    // A tab in the background, or busy with a picture, can take a few seconds to say so. Only a long silence means there isn't one.
    const heardBack = () => { const seen = load('seen', ''); return readyTab() || (seen && seen.id === id ? seen : null) || (seen === id ? seen : null); };
    const taken = () => { const waiting = load('sending', null); return !waiting || waiting.id !== id; }; // only an image tab picks it up
    for (let i = 0; i < (auto ? 32 : DESKTOP ? 10 : 0) && !heardBack() && !taken(); i += 1) await wait(250);
    readySend();
    sending = false;
    showOpener();
    const answer = heardBack() || (taken() ? { id, version: VERSION } : load('seen', ''));
    const stale = answer && answer.id === id && answer.old;
    if (auto) {
      const heard = answer && answer.id === id && !stale;
      if (heard) {
        toldNoTab = false;
        say('Sent to your image tab.');
      } else {
        autoNote = stale ? 'image tab is on an old version' : 'no image tab';
        store('sending', null); // nobody's there, and it mustn't turn up later as a surprise
        say(stale
          ? 'Your image tab is on an older version of this script. Save any pictures you want, then refresh that tab.'
          : 'There\'s no image tab open for automatic pictures.');
        if (!toldNoTab && stale) showNotice(status.textContent);
        else if (!toldNoTab) offerSplit(status.textContent);
        toldNoTab = true;
        lateId = stale ? '' : id;
      }
      return;
    }
    if (stale && DESKTOP) {
      // The old tab has pictures or a prompt worth keeping, so it stays put and a fresh one takes this.
      say('Your image tab was on an older version, so I opened a fresh one.');
      GM_openInTab(IMAGE_URL, { active: true });
      return;
    }
    if (answer === id) {
      say('Your image tab is running an older version of this script. Tap Open a new one for a fresh tab.');
      show(newTabButton, '');
    } else if (answer && answer.id === id && !stale) {
      say(answer.version === VERSION || DESKTOP
        ? DESKTOP ? 'Sent to your image tab.' : 'Sent to your image tab. If it didn\'t open by itself, switch over and it fills itself in, or tap Open a new one.'
        : 'Your image tab is running a different version of this script. Tap Open a new one for a fresh tab.');
      show(newTabButton, '');
    } else if (DESKTOP) {
      store('sending', null);
      closeSheet();
      offerSplit('Your image page isn\'t open yet.');
      return;
    } else {
      closeSheet();
      GM_openInTab(IMAGE_URL, { active: true });
      return;
    }
    // Sent from the round button, so the panel isn't there to say it. On a computer, a plain success needs no pop-up.
    const fine = DESKTOP && answer && answer.id === id && !stale;
    if (sheet.style.display === 'none' && !fine) {
      showNotice(status.textContent, [['Open a new one', () => { hideNotice(); newTabButton.click(); }]]);
      hideSoon(6000);
    }
  };
  on(sendButton, 'click', () => send());
  on(storyButton, 'click', () => send());

  on(newTabButton, 'click', () => {
    if (stopYoung()) return;
    store('sending', { id: `${Date.now()}`, style: styleText(), ...boxes(), text: promptText(), at: Date.now() });
    closeSheet();
    GM_openInTab(IMAGE_URL, { active: true });
  });

  const hideNotice = () => { show(notice, 'none'); show(whisper, 'none'); };
  // Only takes away the message it was set for, not one that came after.
  let noticeCount = 0;
  const hideSoon = (time) => {
    const shown = noticeCount;
    setTimeout(() => { if (shown === noticeCount) hideNotice(); }, time);
  };
  // Level with NovelAI's Generate button, in the first gap to its right. That row sits below the picture.
  const showWhisper = (message, time) => {
    noticeCount += 1;
    show(notice, 'none');
    whisper.textContent = message;
    whisper.style.visibility = 'hidden';
    show(whisper, 'block');
    const { offsetWidth: width, offsetHeight: height } = whisper;
    const bar = generateButton();
    let spot = null;
    if (bar) {
      const box = bar.getBoundingClientRect();
      const top = Math.min(innerHeight - height - 4, box.top + (box.height - height) / 2);
      for (let left = box.right + 10; !spot && left + width + 4 < innerWidth; left += 8) {
        if (clearAt(left, top, width, height)) spot = [left, top];
      }
    }
    const [left, top] = spot || [(innerWidth - width) / 2, 4]; // a phone has no such gap, so the top edge
    whisper.style.left = `${left}px`;
    whisper.style.top = `${top}px`;
    whisper.style.visibility = '';
    if (time) hideSoon(time);
  };
  // The spot nearest the bottom right corner that covers the least of the picture, the writing and anything tappable.
  const placeNotice = () => {
    if (!DESKTOP || notice.style.display === 'none' || notice.matches(':hover')) return; // never moves from under the mouse
    const { offsetWidth: width, offsetHeight: height } = notice;
    const busy = [opener, sheet, ...page.querySelectorAll(`img, canvas, ${EDITOR}, ${TAPPABLE}`)]
      .map((el) => el.getBoundingClientRect())
      .filter((box) => box.width > 8 && box.height > 8 && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight);
    const covers = (left, top) => busy.reduce((sum, box) => sum
      + Math.max(0, Math.min(left + width + 4, box.right) - Math.max(left - 4, box.left))
      * Math.max(0, Math.min(top + height + 4, box.bottom) - Math.max(top - 4, box.top)), 0);
    const spots = [];
    for (let top = innerHeight - height - 8; top >= 8; top -= 8) {
      for (let left = innerWidth - width - 8; left >= 8; left -= 8) {
        spots.push([left, top, covers(left, top) + (innerWidth - left - width + (innerHeight - top - height) * 2) / 100]);
      }
    }
    if (!spots.length) spots.push([8, 8, 0]);
    spots.sort((a, b) => a[2] - b[2]);
    notice.style.visibility = 'hidden'; // so it doesn't find itself
    const [left, top] = spots.slice(0, 40).find((spot) => clearAt(spot[0], spot[1], width, height)) || spots[0];
    notice.style.visibility = '';
    notice.style.left = `${left}px`;
    notice.style.top = `${top}px`;
  };
  const showNotice = (message, buttons = []) => {
    noticeCount += 1;
    show(whisper, 'none');
    const row = make('div', ROW);
    for (const [name, action] of [...buttons, ['Close', hideNotice]]) {
      const button = make('button', NOTICE_BUTTON, name);
      on(button, 'click', action);
      row.append(button);
    }
    notice.replaceChildren(make('div', `line-height:${DESKTOP ? 1.3 : 1.4};`, message), row);
    if (!DESKTOP) notice.append(make('div', 'font-size:11px;opacity:.6;', `Version ${VERSION}${MY_COPY ? ', your copy' : ''}`));
    show(notice, 'flex');
    placeNotice();
  };

  // The first editor is the prompt and the second is not, so only the first is used.
  const promptEditor = () => {
    const first = page.querySelector(EDITOR);
    return first && isVisible(first) ? first : null;
  };

  const writers = [
    (el, text) => {
      el.focus();
      const range = page.createRange();
      range.selectNodeContents(el);
      const selection = page.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      page.execCommand('insertText', false, text);
    },
    (el, text) => {
      const p = page.createElement('p');
      p.textContent = text;
      el.replaceChildren(p);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
  ];

  const copyChoice = (text) => ['Copy prompt', () => { copyText(text); hideNotice(); }];
  const writeInto = async (find, text) => {
    for (const write of writers) {
      const el = find();
      if (!el) return false;
      write(el, text);
      await wait(700);
      const after = find();
      if (after && squash(readEditor(after)) === squash(text)) {
        after.blur();
        return true;
      }
    }
    return false;
  };

  // ---- NovelAI's own character boxes ----
  const until = async (find, time) => {
    for (const end = Date.now() + time; Date.now() < end; await wait(100)) {
      const found = find();
      if (found) return found;
    }
    return null;
  };
  // A plain click first, then a full tap for controls that only listen for touches.
  const press = async (el, worked, time) => {
    if (/generate/i.test(el.textContent)) return null;
    el.click();
    const first = await until(worked, time);
    if (first) return first;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      el.dispatchEvent(new (type[0] === 'p' ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, button: 0 }));
    }
    return until(worked, time);
  };
  const BUTTONS = 'button, [role="button"]';
  // The innermost elements with this text. An icon may sit beside the words.
  const labelled = (test) => {
    const fits = (el) => test((el.tagName === 'INPUT' ? el.value || el.placeholder : el.textContent).trim());
    return [...page.querySelectorAll('body *')].filter((el) => !el.closest(EDITOR) && fits(el) && ![...el.children].some(fits) && isVisible(el));
  };
  const heading = () => labelled((text) => text === 'Character Prompts')[0];
  const withButtons = (el, count) => {
    for (let area = el; area && area !== page.body; area = area.parentElement) {
      const found = [...area.querySelectorAll(BUTTONS)];
      if (found.length >= count) return found;
    }
    return [];
  };
  const boxTitles = () => labelled((text) => /^Character \d+$/.test(text));

  // Each box's row of buttons is: up, down, on or off, delete.
  const clearBoxes = async () => {
    for (let count = boxTitles().length; count; count = boxTitles().length) {
      const remove = withButtons(boxTitles()[count - 1], 4)[3];
      if (!remove || remove.textContent.trim()) return false;
      if (!await press(remove, () => boxTitles().length < count, 1200)) return false;
    }
    return true;
  };

  let boxLog = '';
  const addBox = async ({ kind, text }) => {
    boxLog = 'no + button';
    const add = heading() && withButtons(heading(), 1).find((el) => !/\w/.test(el.textContent));
    if (!add) return false;
    boxLog = 'menu';
    const before = new Set(page.querySelectorAll(EDITOR));
    const choice = await press(add, () => labelled((label) => label === kind)[0], 1200);
    if (!choice) return false;
    boxLog = 'no new box';
    // A new box starts with just "girl," or "boy," in it.
    const fresh = () => {
      const seen = [...page.querySelectorAll(EDITOR)].filter(isVisible);
      return seen.find((el) => !before.has(el)) || seen.slice(1).find((el) => /^(?:girl|boy|other),?$/.test(readEditor(el).trim()));
    };
    const el = await press(choice.closest(`${BUTTONS}, [role="menuitem"], [role="option"]`) || choice, fresh, 2000);
    if (!el) return false;
    boxLog = 'text';
    await wait(200);
    return writeInto(() => (el.isConnected ? el : fresh()), text);
  };

  // ---- Knowing our own prompts, and tapping Generate ----
  const plain = (text) => squash(text).toLowerCase();
  const listOf = (key) => { const list = load(key, []); return Array.isArray(list) ? list : []; };
  // Only word for word. One tag changed by hand makes it his.
  const weWrote = (text) => [load('lastFilled', ''), ...listOf('filled')].some((old) => old && plain(old) === plain(text));
  const weWroteBox = (text) => /^(?:girl|boy|other)?,?$/.test(plain(text)) || listOf('filledBoxes').some((old) => plain(old) === plain(text));

  // ---- Looking after a prompt he typed or changed himself ----
  // The editor in a character box, or nothing when the box is folded up.
  const boxEditor = (title, titles) => {
    for (let area = title.parentElement; area && area !== page.body; area = area.parentElement) {
      if (titles.filter((other) => area.contains(other)).length > 1) return null;
      const el = [...area.querySelectorAll(EDITOR)].find((found) => found !== promptEditor() && isVisible(found));
      if (el) return el;
    }
    return null;
  };
  let lastLook = null; // the prompt and boxes as last seen, since the panel folds away after a picture
  let writing = false; // this script is the one changing the boxes
  let handAt = -Infinity; // he typed in a prompt or box on this page
  let filledAt = -Infinity;
  let his = false; // what's in the boxes was changed here by him, not just found when the page opened
  on(page, 'beforeinput', (event) => {
    if (onImage() && !writing && event.isTrusted && event.target.closest && event.target.closest(EDITOR)) { handAt = Date.now(); his = true; }
  }, true);
  const look = () => {
    const el = promptEditor();
    if (!el) {
      const folded = page.querySelector(EDITOR);
      return lastLook || { main: folded ? squash(readEditor(folded)) : '', boxes: [] };
    }
    const titles = heading() || !lastLook ? boxTitles() : null;
    const before = lastLook ? lastLook.boxes : [];
    const boxes = !titles ? before : titles.map((title, i) => {
      const editor = boxEditor(title, titles);
      return editor ? squash(readEditor(editor)) : titles.length === before.length ? before[i] : null; // null can't be read
    });
    lastLook = { main: squash(readEditor(el)), boxes };
    return lastLook;
  };
  const changedByHim = ({ main, boxes }) => !!main && !weWrote(main) || boxes.some((text) => (text === null ? handAt > filledAt : !weWroteBox(text)));
  // Whether everything in one prompt is still there in another.
  const holds = (now, old) => plain(now.main) === plain(old.main) && now.boxes.length >= old.boxes.length
    && old.boxes.every((text) => text === null || now.boxes.some((other) => other === null || plain(other) === plain(text)));
  const KEPT_HERE = 'story-to-image-kept'; // marks this tab as the one the copy came from
  const keep = (what) => {
    const kept = load('kept', null);
    if (!kept || kept.main !== what.main || kept.boxes.join('\n') !== what.boxes.join('\n')) store('kept', { ...what, at: Date.now() });
    sessionStorage.setItem(KEPT_HERE, '1');
  };
  const putBack = async (kept) => {
    if (writing) return;
    writing = true;
    try {
      const boxes = kept.boxes.filter(Boolean);
      showWhisper('Putting it back...');
      const copies = [['Copy prompt', () => copyText(kept.main)], ...boxes.map((text, i) => [`Copy box ${i + 1}`, () => copyText(text)])];
      const again = ['Try again', () => putBack(kept)];
      if ((!promptEditor() || boxes.length && !heading()) && !await openPanel()) {
        showNotice('Open the Prompt tab so you can see the prompt and Character Prompts, then tap Try again.', [again, ...copies]);
        return;
      }
      let ok = await clearBoxes() && (kept.main ? await writeInto(promptEditor, kept.main) : true);
      for (const text of boxes) {
        ok = ok && await addBox({ kind: /\bgirl\b/i.test(text) ? 'Female' : /\bboy\b/i.test(text) ? 'Male' : 'Other', text }).catch(() => false);
      }
      his = true;
      if (ok) showWhisper('Your prompt is back', 4000);
      else showNotice('It wouldn\'t all go back in. Try again, or copy each part and paste it in yourself.', [again, ...copies]);
    } finally {
      writing = false;
      look();
    }
  };
  // Goes on the message already showing, if there is one, so neither hides the other.
  const offerBack = (kept, message) => {
    const button = ['Put it back', () => putBack(kept)];
    if (notice.style.display === 'none') { showNotice(message, [button]); return; }
    const extra = make('button', NOTICE_BUTTON, button[0]);
    on(extra, 'click', button[1]);
    notice.children[1].prepend(extra);
    placeNotice();
  };
  let promptSince = 0;
  let checkedKept = false;
  let lastSign = '';
  const guardPrompt = () => {
    if (writing || filling || !promptEditor()) return;
    promptSince = promptSince || Date.now();
    if (Date.now() - promptSince < 4000) { look(); return; } // NovelAI may still be putting its own copy back
    const sign = [...page.querySelectorAll(EDITOR)].map(readEditor).join('\n\n');
    if (checkedKept && sign === lastSign) return; // looking properly is slow, so only after a change
    lastSign = sign;
    const before = lastLook;
    const now = look();
    if (!checkedKept) {
      checkedKept = true;
      const kept = sessionStorage.getItem(KEPT_HERE) && load('kept', null);
      if (kept && !his) {
        if (holds(now, kept)) his = true;
        else {
          sessionStorage.removeItem(KEPT_HERE);
          offerBack(kept, 'The prompt you had here went when the page reloaded. I kept a copy.');
          return;
        }
      }
    } else if (before && before.main !== now.main) his = true; // pasted, imported or picked from a list
    if (his && changedByHim(now)) keep(now);
  };
  const generateButton = () => [...page.querySelectorAll(BUTTONS)].find((el) => /^(?:\d+\s*)?generate(?=\s*(?:\d|images?|$))/i.test(el.textContent.trim()) && !el.closest(`#${HOST_ID}`) && isVisible(el));
  const isReady = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const costOf = (el) => +((el.textContent.replace(/generate\s*\d*\s*images?/i, '').match(/\d+/) || [0])[0]);
  const tapped = new Set(); // one tap for each prompt sent, never a second
  let generatedAt = 0;
  // Generate goes dim while a picture is being made, and comes back when it's done.
  const timePicture = async (id) => {
    const dim = () => { const button = generateButton(); return !button || !isReady(button); };
    for (let i = 0; i < 12 && !dim(); i += 1) await wait(250);
    if (!dim()) return;
    for (let i = 0; i < 360 && dim(); i += 1) await wait(500);
    if (!dim()) clockImage(id, { made: Date.now() });
  };
  const generate = async (id, done, paid, auto) => {
    if (tapped.has(id)) return;
    const el = await until(() => { const button = generateButton(); return button && isReady(button) && button; }, 45000);
    if (!el || tapped.has(id)) {
      if (!el) showNotice(`${done} I couldn't tap Generate${generateButton() ? ', because it\'s still busy' : ''}, so that one's yours.`);
      return;
    }
    const cost = costOf(el);
    if (cost && auto && !paid) {
      showNotice(`${done} This one costs ${cost} Anlas, and automatic pictures only tap Generate when it's free.`, [['Generate', () => generate(id, done, true)]]);
      return;
    }
    if (cost && !paid && !load('payAlways', false)) {
      showNotice(`${done} This one costs ${cost} Anlas.`, [
        ['Generate', () => generate(id, done, true)],
        ['Always, don\'t ask', () => { store('payAlways', true); generate(id, done, true); }],
      ]);
      return;
    }
    tapped.add(id);
    generatedAt = Date.now();
    clockImage(id, { tapped: generatedAt });
    el.click();
    timePicture(id);
    showWhisper(WORKING_WORDS, 2500);
  };

  // After a picture is made, the prompt panel folds down to one line of the prompt
  // above Generate. Tapping that line opens it. Only a line that reads like the prompt is tapped.
  const panelOpen = () => !!promptEditor() && !!heading();
  const openPanel = async () => {
    const bar = generateButton();
    if (panelOpen() || !bar) return panelOpen();
    const hidden = page.querySelector(EDITOR);
    const starts = [hidden ? readEditor(hidden) : '', load('lastFilled', ''), ...listOf('filled')].map((text) => squash(text).slice(0, 16)).filter((text) => text.length > 5);
    const top = bar.getBoundingClientRect().top;
    const line = labelled((text) => starts.some((start) => squash(text).startsWith(start))).find((el) => {
      const box = el.getBoundingClientRect();
      return box.bottom <= top + 8 && box.top > top - 140 && box.height < 70;
    });
    if (!line) return false;
    for (const el of [line, line.parentElement]) if (await press(el, panelOpen, 1000)) return true;
    return false;
  };

  const fillPage = async ({ id = '', text, base = text, people = [], style = '', auto = false }) => {
    if (people.length && !heading() && !await openPanel()) {
      showNotice('Pull the prompt panel up so you can see Character Prompts, then tap Carry on.', [['Carry on', () => fill({ id, text, base, people, style, auto })], copyChoice(text)]);
      return;
    }
    showWhisper('Filling in...');
    if (boxTitles().length && !await clearBoxes()) {
      showNotice('I couldn\'t clear the old character boxes. Delete them, then try again.', [['Try again', () => fill({ id, text, base, people, style, auto })], copyChoice(text)]);
      return;
    }
    if (!await writeInto(promptEditor, base)) {
      showNotice('The prompt box wouldn\'t take it. Copy it and paste it in yourself.', [copyChoice(text)]);
      return;
    }
    store('lastFilled', squash(base));
    store('filled', [squash(base), ...listOf('filled').filter((old) => old !== squash(base))].slice(0, 12));
    const boxTexts = people.map((person) => squash(person.text));
    store('filledBoxes', [...boxTexts, ...listOf('filledBoxes').filter((old) => !boxTexts.includes(old))].slice(0, 40));
    for (const [i, person] of people.entries()) {
      if (!await addBox(person).catch(() => false)) {
        const rest = people.slice(i).map((item) => [`Copy ${item.kind.toLowerCase()}`, () => copyText(item.text)]);
        showNotice(`I filled the main prompt, but character box ${i + 1} wouldn't take (${boxLog}). Add it yourself and paste this in.`, rest);
        return;
      }
    }
    doneWriting();
    if (id) clockImage(id, { filled: Date.now() });
    const done = `Your prompt is in${people.length ? `, with ${people.length} character ${people.length > 1 ? 'boxes' : 'box'}` : ''}${style ? ' and your art style' : ''}.`;
    if (id && (auto || load('generate', true))) {
      await wait(600); // lets the page take in the last box
      await generate(id, done, false, auto);
      return;
    }
    showWhisper('Filled in, ready to generate', 4000);
  };
  const doneWriting = () => {
    writing = false;
    filledAt = Date.now();
    his = false;
    lastLook = null;
    look();
  };
  let replaced = null;
  const fill = async (job) => {
    const now = look();
    // On a second try the page is half cleared, and the copy from the first try is the whole one.
    if (!replaced && changedByHim(now)) { keep(now); replaced = now; }
    writing = true;
    try {
      await fillPage(job);
    } finally {
      if (writing) doneWriting();
      if (replaced) {
        const alone = notice.style.display === 'none';
        offerBack(replaced, 'New prompt is in. I kept your old one.');
        if (alone && DESKTOP) hideSoon(30000);
        if (weWrote(look().main)) { replaced = null; sessionStorage.removeItem(KEPT_HERE); }
      }
    }
  };

  const openedAt = Date.now();
  let filling = false;
  const takePending = async () => {
    if (!onImage() || filling || writing || page.visibilityState !== 'visible') return;
    const left = Date.now() - openedAt < 60000 ? load('left', null) : null;
    const handed = left && Date.now() - left.at < 60000 ? left : null;
    const pending = load('sending', null) || handed || load('pending', null); // 'pending' comes from a story tab older than 0.6.23
    if (!pending || Date.now() - pending.at > PENDING_LIFE || outdated()) return;
    filling = true;
    try {
      store('sending', null);
      store('pending', null);
      store('left', null);
      if (pending.id) clockImage(pending.id, { got: Date.now() });
      if (pending === handed || (load('seen', '') || {}).id !== pending.id) store('seen', { id: pending.id, version: VERSION });
      for (let i = 0; i < 40 && !promptEditor(); i += 1) {
        if (i % 4 === 2) await openPanel();
        await wait(500);
      }
      if (promptEditor() && !heading()) await openPanel(); // boxes from last time are behind it
      await wait(500);
      const el = promptEditor();
      const { text } = pending;
      const go = () => fill(pending);
      if (!el) {
        showNotice('I can\'t see the prompt box. Open the Prompt tab, then try again.', [['Try again', go], copyChoice(text)]);
        return;
      }
      const current = squash(readEditor(el));
      // Only a prompt he typed or changed is worth asking about. Ours, and the boxes with it, just go.
      const theirs = changedByHim(look());
      if (theirs || (!current && boxTitles().length)) {
        showNotice(boxTitles().length ? 'There\'s a prompt and character boxes here that I didn\'t write, or that you\'ve changed. Replace them all? I\'ll keep a copy.' : 'There\'s a prompt here that I didn\'t write, or that you\'ve changed. Replace it? I\'ll keep a copy.', [['Replace it', go], copyChoice(text)]);
        return;
      }
      await fill(pending);
    } finally {
      filling = false;
    }
  };

  // An image tab holding pictures doesn't reload itself, so it may be on an old version.
  // It then keeps quiet, and the story tab opens a fresh one instead.
  const outdated = () => newer(newestSeen(), VERSION);
  const arrived = (name, before, pending) => {
    const seen = load('seen', '') || {};
    if (!onImage() || !pending || (seen.id === pending.id && !seen.old)) return;
    if (outdated()) {
      // A newer tab gets to answer first.
      setTimeout(() => {
        const now = load('seen', '') || {};
        if (now.id !== pending.id) store('seen', { id: pending.id, version: VERSION, old: true });
      }, 400);
      return;
    }
    store('seen', { id: pending.id, version: VERSION });
    store('ready', { id: pending.id, version: VERSION }); // an old tab left open writes over 'seen', but not this
    // Beside the story in Split View it's already in sight, and coming to the front would take the cursor.
    if (page.visibilityState !== 'visible' && !pending.auto) window.focus(); // Violentmonkey brings this tab to the front
    takePending();
  };
  GM_addValueChangeListener('sending', arrived);
  GM_addValueChangeListener('pending', arrived);
  on(page, 'visibilitychange', takePending);

  // A tab left open through an update keeps its old script until it reloads.
  // Nothing tapped or typed since the page opened or he came back to it, so nothing to lose.
  let untouched = true;
  let usedAt = 0;
  for (const type of ['pointerdown', 'keydown', 'input']) on(page, type, () => { untouched = false; usedAt = Date.now(); }, true);
  // A picture he starts himself needs its time to finish too, the same as one started from here.
  const started = () => { if (onImage()) generatedAt = Date.now(); };
  on(page, 'click', ({ target }) => { const button = onImage() && generateButton(); if (button && button.contains(target)) started(); }, true);
  on(page, 'keydown', ({ key, ctrlKey, metaKey }) => { if (key === 'Enter' && (ctrlKey || metaKey)) started(); }, true);
  let quietText = '';
  let quietSince = 0;
  // Half-typed words would be lost in a reload. Pictures would too, but he wants the update more.
  const promptAtRisk = () => handAt > 0 || changedByHim(look());
  const safeToReload = () => {
    if (onImage()) return !filling && !writing && Date.now() - generatedAt > 90000 && !promptAtRisk();
    const text = trackedEditor ? readEditor(trackedEditor) : '';
    if (text !== quietText || !quietSince) { quietText = text; quietSince = Date.now(); }
    // An open panel doesn't hold an update up, unless it's busy or he's changing something in it.
    const free = !draftButton.disabled && !sending && (sheet.style.display === 'none' || !editing());
    const reading = draft && sheet.style.display !== 'none' && Date.now() - usedAt < 20000; // still looking at it
    return free && !reading && (untouched && sheet.style.display === 'none' || Date.now() - quietSince > 8000 && Date.now() - typedAt > 8000);
  };
  const AT_RISK = 'I haven\'t refreshed this tab, because it has a prompt you typed or changed. Reload keeps a copy, minus the undesired content.';
  const reloadPage = () => {
    if (onImage() && changedByHim(look())) keep(look());
    location.reload();
  };
  let toldVersion = '';
  const checkVersion = () => {
    const latest = newestSeen();
    if (!newer(latest, VERSION) || !(onStory() || onImage())) return;
    const tried = sessionStorage.getItem('story-to-image-reload') === latest;
    if (!tried && safeToReload()) {
      sessionStorage.setItem('story-to-image-reload', latest);
      location.reload();
      return;
    }
    if (toldVersion === latest || page.visibilityState !== 'visible' || (!tried && (onStory() || !promptAtRisk()))) return; // anything else is only a short wait
    toldVersion = latest;
    if (tried) {
      showNotice(`Version ${latest} is installed, but reloading this tab still gives ${VERSION}. Open a fresh tab, then close this one.`, [['Open a fresh tab', () => GM_openInTab(location.href, { active: true })]]);
    } else {
      showNotice(`Version ${latest} is installed. ${AT_RISK}`, [['Reload', () => { sessionStorage.setItem('story-to-image-reload', latest); reloadPage(); }]]);
    }
  };
  // An open tab can't see that Violentmonkey has a new version, so it asks GitHub for the
  // version number, gives Violentmonkey time to fetch it, then reloads. It only reads that number.
  const HOME = 'https://raw.githubusercontent.com/ryancan222/novelai-story-to-image/main/';
  const LOOK_EVERY = 5 * 60 * 1000;
  const FETCH_TIME = [3, 7, 12]; // minutes to allow before each reload
  const WAITING = 'story-to-image-waiting';
  const readWaiting = () => { try { return JSON.parse(sessionStorage.getItem(WAITING)) || {}; } catch { return {}; } };
  let looked = 0;
  let toldWaiting = '';
  let hiddenAt = 0;
  let probedAt = 0;
  on(page, 'visibilitychange', () => {
    if (page.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
    probedAt = 0; // he may just have updated it in Violentmonkey
    if (Date.now() - hiddenAt < 60000) return;
    looked = 0; // back after a while, so look straight away
    untouched = true;
  });
  const probe = () => {
    if (Date.now() - probedAt < 6000) return;
    probedAt = Date.now();
    page.querySelectorAll(`iframe[name="${PROBE}"]`).forEach((old) => old.remove());
    const frame = page.createElement('iframe');
    frame.name = PROBE;
    frame.style.display = 'none';
    frame.src = '/robots.txt';
    page.documentElement.append(frame);
    setTimeout(() => frame.remove(), 5000);
  };
  // ---- Updating without Violentmonkey's install page ----
  // The newer file comes from the same address Violentmonkey uses. It's kept in Violentmonkey's own storage, and the
  // few lines at the top of the installed file run it from the next load. Some pages don't allow that, so ask first.
  const canRun = !MY_COPY && (() => { try { return (0, eval)('1') === 1; } catch { return false; } })();
  const NEWS_EVERY = 3 * 60 * 1000; // between all the open tabs, because GitHub only answers so many an hour
  let fetching = false;
  const newestCommit = async () => {
    const commit = await read('https://api.github.com/repos/ryancan222/novelai-story-to-image/commits/main', { Accept: 'application/vnd.github.sha' });
    return /^[0-9a-f]{40}$/.test(commit) ? HOME.replace(/main\/$/, `${commit}/`) : HOME;
  };
  const isVersion = (text) => /^\d+(?:\.\d+){1,3}$/.test(text);
  // True once the new version is in and the tabs have been told.
  const takeNewer = async (folder, version) => {
    if (GM_getValue('newerFailed', '') === version) return false;
    const code = await read(`${folder}novelai-story-to-image.user.js`);
    const [, found] = code.match(/^\/\/ @version\s+(\S+)/m) || [];
    if (found !== version || !code.startsWith('// ==UserScript==') || !/^\/\/ @namespace\s+ryan-story-to-image$/m.test(code) || !code.endsWith('}')) return false;
    GM_setValue('newer', { version, code });
    store('latest', version);
    return true;
  };
  const lookForNews = async () => {
    if (fetching || page.visibilityState !== 'visible' || !(onStory() || onImage()) || Date.now() - GM_getValue('newsAt', 0) < NEWS_EVERY) return;
    fetching = true;
    GM_setValue('newsAt', Date.now());
    try {
      const folder = await newestCommit();
      const version = await read(`${folder}version.txt`);
      if (isVersion(version) && newer(version, VERSION) && newer(version, newestSeen())) await takeNewer(folder, version);
    } finally { fetching = false; }
  };
  const lookForVersion = () => {
    if (page.visibilityState !== 'visible' || Date.now() - looked < LOOK_EVERY || !(onStory() || onImage())) return;
    looked = Date.now();
    GM_xmlhttpRequest({
      method: 'GET',
      url: `${HOME}version.txt`,
      anonymous: true,
      timeout: 20000,
      onload: ({ status, responseText }) => {
        const version = responseText.trim();
        if (status !== 200 || !/^\d+(?:\.\d+){1,3}$/.test(version) || !newer(version, VERSION) || readWaiting().version === version) return;
        sessionStorage.setItem(WAITING, JSON.stringify({ version, since: Date.now(), tries: 0 }));
      },
      onerror: () => {},
      ontimeout: () => {},
    });
  };
  // GitHub keeps handing out an old copy for up to five minutes, except by the exact commit.
  const read = (url, headers = {}) => new Promise((done) => {
    GM_xmlhttpRequest({ method: 'GET', url, headers, anonymous: true, timeout: 15000, onload: ({ status, responseText }) => done(status === 200 ? responseText.trim() : ''), onerror: () => done(''), ontimeout: () => done('') });
  });
  const tellUpdate = (text) => { updateText.textContent = text; show(updateText, 'block'); };
  let warned = false;
  on(updateButton, 'click', async () => {
    if (updateButton.disabled) return;
    if (MY_COPY && !warned) {
      warned = true;
      tellUpdate('This is your own copy. Updating puts the ordinary version back over your changes, so save them somewhere first, then tap this again.');
      return;
    }
    updateButton.disabled = true;
    tellUpdate('Looking...');
    const folder = await newestCommit();
    const version = await read(`${folder}version.txt`);
    updateButton.disabled = false;
    if (!/^\d+(?:\.\d+){1,3}$/.test(version)) { tellUpdate('GitHub didn\'t answer. Try again in a minute.'); return; }
    if (!MY_COPY && !newer(version, VERSION)) { tellUpdate('You have the newest version.'); return; }
    if (canRun && await takeNewer(folder, version)) {
      tellUpdate(`Version ${version} is in. Refreshing...`);
      sessionStorage.setItem('story-to-image-reload', version);
      setTimeout(() => location.reload(), 800);
      return;
    }
    tellUpdate(`Version ${version} is out. Tap install on the page that opens, then come back here and close this panel. This tab reloads itself.`);
    // Ready to reload as soon as he's back and the panel is shut.
    sessionStorage.setItem(WAITING, JSON.stringify({ version, since: Date.now() - FETCH_TIME[0] * 60000, tries: 0 }));
    sessionStorage.removeItem(PROBE);
    GM_openInTab(`${folder}novelai-story-to-image.user.js`, { active: true });
  });
  const awaitVersion = () => {
    if (MY_COPY) return;
    // Violentmonkey may have the new one already, however it got there. Its frame says so, and checkVersion reloads.
    if (page.visibilityState === 'visible' && (onStory() || onImage()) && Date.now() - probedAt > 60000) probe();
    if (canRun) lookForNews();
    lookForVersion();
    const waiting = readWaiting();
    if (!waiting.version || page.visibilityState !== 'visible' || !(onStory() || onImage())) return;
    if (!newer(waiting.version, VERSION)) { sessionStorage.removeItem(WAITING); return; }
    if (canRun && !newer(waiting.version, newestSeen())) return; // it's in, so checkVersion does the rest
    const minutes = (Date.now() - waiting.since) / 60000;
    safeToReload(); // starts the clock on how long the story has been quiet
    if (minutes < 30) probe();
    // The frame answers and still has the old one, so a reload would change nothing.
    const probed = sessionStorage.getItem(PROBE);
    const tooSoon = probed && !newer(probed, VERSION);
    const again = () => {
      sessionStorage.setItem(WAITING, JSON.stringify({ ...waiting, tries: waiting.tries + 1 }));
      reloadPage();
    };
    if (!tooSoon && waiting.tries < FETCH_TIME.length) {
      if (minutes < FETCH_TIME[waiting.tries]) return;
      if (safeToReload()) again();
      else if (onImage() && promptAtRisk() && toldWaiting !== waiting.version) {
        toldWaiting = waiting.version;
        showNotice(`Version ${waiting.version} is out. ${AT_RISK}`, [['Reload', again]]);
      }
    } else if (toldWaiting !== waiting.version && minutes >= FETCH_TIME[FETCH_TIME.length - 1] + 1) {
      toldWaiting = waiting.version;
      showNotice(`Version ${waiting.version} is out, but this tab still runs ${VERSION}. Try a fresh tab first. If that's the same, get it now and tap install.`, [
        ['Fresh tab', () => GM_openInTab(location.href, { active: true })],
        ['Get it now', () => GM_openInTab(`${HOME}novelai-story-to-image.user.js`, { active: true })],
      ]);
    }
  };
  if (newer(VERSION, newestSeen())) store('latest', VERSION);
  GM_addValueChangeListener('latest', checkVersion);
  on(page, 'visibilitychange', checkVersion);

  // NovelAI changes pages without reloading, and may rebuild the page as it loads.
  const tick = () => {
    if (!host.isConnected) page.documentElement.append(host);
    if (!onStory() && sheet.style.display !== 'none') show(sheet, 'none');
    // One of these going wrong mustn't stop the rest.
    for (const [name, job] of [
      ['button', showOpener],
      ['story', () => onStory() && followStory()],
      ['place', placeOpener],
      ['notice', placeNotice],
      ['image', () => onImage() && takePending()],
      ['guard', () => onImage() && guardPrompt()],
      ['version', checkVersion],
      ['reload', awaitVersion],
      ['draft', autoDraft],
    ]) {
      const failed = (error) => { tickTrouble = `${name}: ${error && error.name}`; };
      try { Promise.resolve(job()).catch(failed); } catch (error) { failed(error); }
    }
  };
  tick();
  setInterval(tick, 1000);
})(String.raw`1girl|68|1girls|sole female
solo|67|female solo|solo female
long hair|66|/lh|longhair
breasts|65|/b|boobs|breast|breats|oppai|tits
looking at viewer|65|/lav|/pec|pov eye contact
blush|65|blushing|flush|flushed
smile|65|:)|:}|smiling
open mouth|64|mouth open
short hair|64|short-hair|shorthair
simple background|63|/sbg|/simplebg
shirt|63|shirt only|shirts
blue eyes|62|blueeyes|light blue eyes
large breasts|62|big breasts|large boobs|large breast|large tits|/lb
long sleeves|62|long sleeve|/lsleeves
skirt|62
blonde hair|62|blond|blonde|/blondeh|blondehair|blond hair|gold hair|yellow hair
multiple girls|62|/ngirls
black hair|62|/blackh|black-hair|blackhair|dark hair
white background|62|/wbg|/whitebg
brown hair|62|/brownh|brown-hair|brownhair|brunette|chocolate hair
hair ornament|62|hair accessories|hair accessory|hair decs|hair ornaments|/hornament
1boy|61|1boys|sole male
holding|61|hold|holding object
gloves|61|glove
dress|61
red eyes|61|red eye|redeyes
hat|61
bow|61|bows
animal ears|61|kemonomimi|pokemon ears
closed mouth|61
thighhighs|61|naked thighhighs|nude thighhighs|stocking|stockings|/t|thighhgihs|thighhigh|thigh highs|thighhighs only|thighhigs|thighighs
hair between eyes|61|bangs between eyes
navel|61|belly button|bellybutton
ribbon|60|ribbons
jewelry|60|jewelery|jewellery
2girls|60|2girl|2 girls
cleavage|60|clevage|overboob
bare shoulders|60|bare shoulder|bareshoulders
very long hair|60|hair past waist|/vlh
sitting|60|sit|sitting down
jacket|60
twintails|60|/tt|twintaiks|twintail|twin tails
standing|60
medium breasts|59
blue hair|59|/blueh|bluehair
green eyes|59|green-eyes|greeneyes
brown eyes|59|browneyes|light brown eyes
white shirt|59|white blouse
nipples|59|nipple
purple eyes|59|light purple eyes|purpleeyes|violet eyes
full body|59
underwear|59|shitagi|undergarments
school uniform|59|/s|school girl|schoolgirl|school uniforms|seifuku
collarbone|59|clavicle|clavicles|collarbones
tail|59|animal tail|animal tails|shippo|tails
upper body|59|bust
male focus|59|boys only|guys only|male|male only|man|men
closed eyes|58|eyes closed
white hair|58|whitehair
yellow eyes|58|amber eyes|golden eyes|golden eyes|gold eyes|hazel eyes|hazeleyes|yelloweyes
pink hair|58|magenta hair|/pinkh|pinkhair
multicolored hair|58|multicolor hair
grey hair|58|gray hair
swimsuit|58|bathing suit|mizugi|swim suit|swimsuits
ahoge|58
panties|58|/p|pantie|pantsu|panty
purple hair|58|lavender hair|/purpleh|purple-hair|purplehair|violet hair
monochrome|58|/m|monochome|monochorme|monochromatic
braid|58|braided hair|braids|hair braid
short sleeves|58|/ssleeves
flower|58|flowers
sidelocks|58|forelocks|payot
hair ribbon|58|hair ribbons|/hribbon|ribbon hair ornament|ribbon in hair|ribbons in hair
ponytail|58|long ponytail|pony tail
weapon|58|weapons
ass|58|butt|butt cheeks|buttocks|oshiri|rearend
heart|58|<3|hearts
thighs|58|thigh
earrings|57|aqua earrings|black earrings|blue earrings|brown earrings|ear ring|earring|ear rings|green earrings|grey earrings|pink earrings|purple earrings|red earrings|white earrings|yellow earrings
cowboy shot|57
:d|57
hetero|57
comic|57|comics|manga
outdoors|57|outdoor|outside
hair bow|57|hairbow|hair bows
pantyhose|57|panty hose|tights
sweat|57|sweating
red hair|57|/redh|redhair|red head|redhead
bikini|57
greyscale|57|black and white|b&w|grayscale
pleated skirt|57
frills|57|frill|frilled|frilly|ruffles
nude|57|naked
open clothes|57|open clothing
small breasts|57
parted lips|57
teeth|57|bared teeth
hairband|57|hair band
multiple boys|57|/nboys
horns|57
censored|57|censor|censoring
boots|57|boot|naked boots
collared shirt|57|collared blouse
lying|56|laying|laying down|lying down
necktie|56|neck tie|tie
shorts|56|short pants
food|56
wings|56|wing
black gloves|56|black glove
sky|56|sky background
one eye closed|56|wink
alternate costume|56|/acos|alternate outfit|alternate outfit|alternative costume
sleeveless|56|no sleeves
detached sleeves|56|armsleeves|detached sleeve|/dsleeves|naked sleeves
pants|56|long pants|slacks|trousers
green hair|56|/greenh|greenhair
shoes|56|shoe
penis|56|cock|cocks|dick|dicks
choker|56
japanese clothes|56|japanese clothing|traditional japanese clothes|wafuku
virtual youtuber|56|vtuber
pointy ears|56|elf ears|elven ears|long ears|pointed ears|pointy ear|pointy-ears
socks|56|leghighs|naked socks|sock
tongue|56|tongues
medium hair|56|shoulder-length hair
artist name|56
barefoot|56|bare feet|barefeet|bare foot
glasses|56|megane|meganekko|meganeko
pussy|56|manko|vagina|vulva
indoors|56
solo focus|56
hand up|55|hand raised|one hand raised|raised hand
puffy sleeves|55|/psleeves|puffy shoulders
black thighhighs|55
belt|55|belts
day|55
hairclip|55|barrette|hair clip|hair clips|hairclips
official alternate costume|55|alternate costume (official)|official alternate outfit
fang|55
serafuku|55|sailor fuku|/se
elbow gloves|55|/eg|long gloves|opera gloves
bowtie|55|bow tie|neck bow
2boys|55|2boy
midriff|55
white gloves|55|white glove
black skirt|55
hood|55
signature|55|artist signature|autograph|signed
cloud|55|clouds
blunt bangs|55
black footwear|55|black boots|black shoes
dark skin|55|brown skin|darkskin|dark skin female|dark skinned female
looking back|54|looking over shoulder|turning
cat ears|54|/cat|catears|nekomimi
hair flower|54|flower hair ornament|flower in hair|hairflower|hair flowers|/hflower
tongue out|54
pink eyes|54
sailor collar|54
sword|54|swords
stomach|54
speech bubble|54|speech balloon|text bubble|word bubble
sex|54|fuck|fucking
white dress|54
twitter username|54|artist twitter
halo|54
looking at another|54
grey background|54|gray background|/graybg|/greybg
holding weapon|54
fingerless gloves|54|fingerless glove
miniskirt|54|mini skirt|short skirt
wide sleeves|54|/wsleeves
spread legs|54|legs spread|open legs|spread leg
mole|54|beauty mark
on back|54|lying on back|supine
cum|54|cumshot|semen|sperm
necklace|54
streaked hair|54|highlights
hair over one eye|54|eye covering bang|hair over eye|/hooe
hair bun|54
3girls|54|3girl
armpits|54|armpit|showing armpits
chibi|54|super deformed
off shoulder|54|off-shoulder|off shoulders
open jacket|54|open blazer|open track jacket
kimono|54
nail polish|54|colored nails|nailpolish|nail varnish|painted nails
two-tone hair|54|/tth|two-tone-hair|two tone hair
english text|54|english
orange hair|54
star (symbol)|54
striped clothes|54|striped clothing
tears|54|tear
black dress|54
grin|54|grinning
black jacket|54|black blazer
from behind|54|viewed from behind
black eyes|54|dark eyes
rabbit ears|54|bunny ear|bunny ears|rabbit ear
sweatdrop|54|sweat drop|sweat drops|sweatdrops
blurry|54|blurred
bag|54|bags
coat|54
water|53
from side|53|side|side view|viewed from side
yuri|53|girl love|girl's love|girls love|lesbian|shoujo-ai
vest|53
cape|53
white thighhighs|53
black shirt|53|black blouse
armor|53|armour
scarf|53|muffler
red bow|53
huge breasts|53|/hb|huge boobs|huge breast|huge tits
arm up|53|arm raised|one arm up|raised arm
clothes lift|53
leotard|53
apron|53
character name|53
bra|53
feet|53|foot
mosaic censoring|53|mosaic censor|pixel censor|rough censoring
high heels|53|heels|highheels
sweater|53|sweatshirt
vaginal|53|vaginal penetration|vaginal sex
animal ear fluff|53
blue sky|53
crop top|53
black pantyhose|53
parted bangs|53
bracelet|53|bracelets|wristlet
collar|53
arms up|53|arms above|arms above head|arms raised|hands above head|raised arms
:o|53|:0
dated|53
white panties|53
completely nude|53|completely naked
grey eyes|53|gray eyes|silver eyes
cup|53|cups|drinking cup
red ribbon|53
hands up|53|hands raised
twin braids|53|double braid|twin braid|twinbraid|twinbraids
fingernails|53|fingernail|finger nails
looking to the side|53|looking aside|looking to side
dark-skinned female|53|dark skinned female
side ponytail|52|side tail|sidetail
aqua eyes|52|cyan eyes|teal eyes|turquoise eyes
puffy short sleeves|52|short puffy sleeves
v-shaped eyebrows|52
flat chest|52|flatchest|flat chested|pettanko|titty buds|tsurupeta
blue skirt|52
two side up|52|two sides up
neckerchief|52
orange eyes|52
eyelashes|52|eye lashes
tree|52|trees
symbol-shaped pupils|52|symbol shaped pupils
multiple views|52
sleeves past wrists|52|sleeves past wrist
covered nipples|52|covered erect nipples|erect nipple|erect nipplees|erect nipples|erect nipples under clothes|errect nipples|perky nipples
fur trim|52|fur lining
mole under eye|52
cat tail|52|cat tails
clothing cutout|52
strapless|52
hand on own hip|52|hand on hip|hand on waist
see-through clothes|52|see-through|seethrough|sheer clothes|sheer clothing|transparent clothing
black choker|52
toes|52
upper teeth only|52|upper teeth
legs|52|leg
wrist cuffs|52|detached cuffs|wrist cuff|wristcuff|wristcuffs
v|52|peace sign|v sign
feet out of frame|52
sketch|52|rough|rough sketch|/sk
bar censor|52|censor bar|censor bars
sleeveless shirt|52|sleeveless blouse
sleeveless dress|52
wet|52|soaked|wet body|wet skin
sparkle|52|sparkles|sparkling
loli|52|lolicon|rori
maid|52|maid costume|maid dress|maid outfit|maids|maid uniform
groin|52|adonis belt|hip lines|mound of venus
no humans|52|no human
fake animal ears|52
pokemon (creature)|52
fox ears|52|/fox|kitsunemimi
torn clothes|52|ripped clothes|ripped clothing|tornclothes|torn clothing
gun|52|firearm|guns
maid headdress|52|maid cachusha|maid headband
pillow|52|black pillow|blue pillow|green pillow|grey pillow|orange pillow|pillows|pink pillow|purple pillow|red pillow|white pillow|yellow pillow
thigh strap|52|legband|thigh band|thighband|thigh belt|thigh straps
muscular|52|muscle|muscles|muscular male
black pants|51
short shorts|51|booty shorts|hot pants|hotpants|minishorts
buttons|51|button
gradient background|51|/gbg|/gradientbg
ascot|51|cravat|jabot
head tilt|51
sash|51
lips|51
bare arms|51
book|51|books
neck ribbon|51
black bow|51
gradient hair|51
cosplay|51
one-piece swimsuit|51|one-piece|one piece swimsuit
pubic hair|51|hairy pussy|pubes|pubichair
border|51|bordered|windowbox|windowboxed
bare legs|51
tattoo|51|tatoo|tattoos
black panties|51
zettai ryouiki|51|absolute territory|zettai ryouki|/zr
uncensored|51|descensored|uncensoring
plaid clothes|51|plaid clothing
covered navel|51|clothed navel
black ribbon|51
hoodie|51
window|51
colored skin|51
detached collar|51
petals|51|flower petals|petal
single braid|51
blurry background|51
profile|51|in profile
blood|51
kneehighs|51|knee highs|kneehigh socks|knee socks|kneesocks
floating hair|51|hair blowing|space hair
double bun|51|buns|double buns|double hair bun|hair buns|odango|twin bun|twin buns
shiny skin|51|glistening skin
makeup|51|make-up|make up
mask|51|masks
facial hair|51
dress shirt|51
pov|51|male pov
black shorts|51
bodysuit|51|body suit
blue background|51|/bluebg|light blue background
hug|51|embrace|hugging
aqua hair|51|cyan hair|teal hair|turquoise hair
blue dress|51|dark blue dress
swept bangs|51
horse ears|51
dutch angle|51
shadow|51|shadows
expressionless|51|emotionless|neutral expression|unexpressive
bell|51|bells
capelet|51|mantle|shoulder cape
kneeling|51|on knees
sideboob|51|side boob|side boobs|sideboobs
copyright name|51|copyright abbreviation|copyright title|title drop|title name
turtleneck|51|turtle neck
open shirt|51|open blouse|openshirt|/os|shirt open
:3|51
night|51
leaning forward|51
anus|51|ass hole|asshole|butt hole|butthole
blue bow|51
horse girl|51|pony girl
hair intakes|51|hair vents
heterochromia|51|odd eye
skindentation|51
saliva|51|drool|spit
black bikini|51|black bikini bottom|black bikini top
highleg|51
white jacket|51
low twintails|50
white socks|50|white kneehighs
watermark|50|copyright notice|watermarked
4girls|50|4girl
red skirt|50
scar|50|scars
on bed|50
^ ^|50|^^
brown footwear|50|brown boots|brown shoes
pussy juice|50|pussyjuice|pussy juice drip|vaginal juices|wet pussy
siblings|50
fruit|50|fruits
piercing|50|pierced|piercings
black hat|50
frown|50|:(|:{|frowning
alternate hairstyle|50|/ahs|alternate hair style|alternative hair style|alternative hairstyle
holding sword|50|holding katana|holding rapier
bed|50
rose|50|roses
bird|50|birds
chinese clothes|50
nose blush|50
leaf|50|leaves
one side up|50
fox tail|50
fangs|50
wavy hair|50
soles|50|sole
chain|50|chains
animal|50|animals
depth of field|50|/dof|focus blur
playboy bunny|50|bunnygirl|bunny suit|bunnysuit|playboy bunny leotard
blush stickers|50|blush sticker
beret|50
cum in pussy|50|cum inside|nakadashi
no bra|50
glowing|50|glow
halterneck|50|halter|halter top|haltertop
thick thighs|50|big thighs|fat thighs|thighthick|thunder thighs
white footwear|50|white boots|white shoes
military|50
holding hands|50|hand holding|handholding|holding another's hand
ocean|50|sea
thick eyebrows|50
witch hat|50|witches hat|witchhat
underboob|50|under boob|underbreast
headband|50|head band
4koma|50|4coma|yonkoma
muscular male|50
blue shirt|50|blue blouse
from above|50|aerial view|viewed from above|view from above
phone|50|telephone
headphones|50|headphone
facial mark|50|facial marking|facial markings|facial marks
cameltoe|50|camel toe
embarrassed|50|embarassed|embarrased|embarrassing|embarrassment
erection|50|erect penis
military uniform|50
looking down|50
bottomless|50|bottom less
side-tie bikini bottom|50|side-tie bikini|side tie bikini
no panties|50|nopan
white bikini|50|white bikini bottom|white bikini top
bed sheet|50|bedsheet|bed sheets|bedsheets|sheet|sheets
abs|50|six pack
blue jacket|50|blue blazer
black socks|50|black kneehighs
sunglasses|50|shades
half-closed eyes|50|eyes half closed
arm support|50
cum on body|50|cum in armpit|cum on arm|cum on armpit|cum on armpits|cum on arms|cum on back|cum on belly|cum on chest|cum on ear|cum on feet|cum on foot|cum on hand|cum on hands|cum on hips|cum on leg|cum on legs|cum on lower body|cum on thigh|cum on thighs|cum on upper body|semen on body|semen on lower body|semen on upper body
pink background|50|/pinkbg
holding food|50
bandages|50|bandage
sandals|50|sandal
hood down|50
pectorals|50|pecs
plaid skirt|50|tartan skirt
bob cut|50|bobbed hair|okappa
no shoes|50
beach|50
frilled dress|50|frilly dress|ruffled dress
happy|50
back|50
white flower|50
short dress|50|mini dress|minidress
chair|50|chairs
red dress|50
black hairband|50
ass visible through thighs|50|ass fangs|butt fangs|gluteal fold
dark-skinned male|50|dark skinned male
drill hair|50|doriru|drillhair
thigh boots|50|thighboots|thighhigh boots
cat girl|50|catgirl
umbrella|50
floral print|49|floral pattern|flower print
on side|49|lying on side
testicles|49|balls
white skirt|49
female pubic hair|49|pubic hair (female)
flying sweatdrops|49|flying sweatdrop
heart-shaped pupils|49|heart shaped pupils
white bow|49
arms behind back|49|/abb|arms behind|hands behind back
groping|49|fondle|fondling|grope
squatting|49|crouch|crouched|crouching|squat
transparent background|49|/tbg|/transparentbg|transparent gif|transparent png
eating|49
ring|49|rings
stuffed toy|49|plush|plush toy|stuffed doll
white border|49
crossed arms|49|arms crossed|arms folded|folded arms
cleavage cutout|49|boob window|cleavage window|heart cleavage cutout|tit window
table|49
6+girls|49|6+girl|6girl|6girls|7girls|8girls|9girls
garter straps|49|garter strap
wariza|49|w-legs|w legs|w-sitting|w sitting
demon horns|49|devil horns
from below|49|low angle|viewed from below|view from below
obi|49
sharp teeth|49|pointed teeth|pointy teeth|spiked teeth
standing on one leg|49|on one foot|on one leg|standing on one foot
portrait|49
bright pupils|49
shirt lift|49|lift shirt|shirtlift|shirt up|/shl|tank top lift|top lift
headgear|49
clothes pull|49
wolf ears|49|coyote ears|ookamimimi
leg up|49|one leg raised
oral|49
black background|49|/blackbg
cat|49|cats|neko
demon girl|49|demongirl|demon girls|succubus
mouth hold|49
cardigan|49
wavy mouth|49
bound|49
helmet|49
tank top|49|tanktop
sunlight|49|sunshine
scrunchie|49|scrunchy
cellphone|49|cell phone|keitai|mobile phone
own hands together|49|hands together
parody|49
thigh gap|49
high ponytail|49
moon|49
trembling|49|shiver|shivering|tremble
antenna hair|49|antennae hair|double ahoge
magical girl|49|magical girls|magic girl|mahou shoujo
crying|49|cry
eyepatch|49|eye patch
hair tubes|49|hair tube
crossed legs|49|crossed legs (lying)|crossed legs (sitting)|crossed legs (standing)|legs crossed
grass|49
colored inner hair|49
fox girl|49
frilled sleeves|49|ruffled sleeves
feathers|49|feather
frilled skirt|49|frilly skirt|ruffled skirt
backpack|49|back pack|ranset|rucksack
blue ribbon|49
bara|49
cloudy sky|49
x hair ornament|49
eyes visible through hair|49|eye through hair
white hat|49
mob cap|49|pillow hat|pillowhat
suit|49|three-piece suit
furry|49|anthro|kemono
red necktie|49
3boys|49|3boy
pink bow|49
light smile|49|faint smile|slight smile
skirt lift|49|lifted skirt|lifting skirt|lift skirt|skirtlift|skirt up|skirt up|/skl
black nails|49|black fingernails
red flower|49
sleeping|49|asleep|sleep
plant|49|plants
topless|49|top less|topless (female)
suspenders|49|suspender
ear piercing|49|pierced ear|pierced ears
blazer|49
bottle|49|bottles
looking up|49
denim|49
1other|49|sole other
fire|49|flame|flames
motion lines|49
couple|48|romance
cross|48
elf|48|elf ears|elven ears
yaoi|48|boy love|boy's love|boys love|gay|shonen-ai|shounen-ai
spiked hair|48|spikey hair|spiky hair
stuffed animal|48|nuigurumi|plushie|plushies|plushy|stuffed animals
red shirt|48|red blouse
single hair bun|48|bun|hair bun|hairbun
white apron|48
bug|48|bugs|insect|insects
formal clothes|48|formal
straddling|48|straddle
?|48|question mark
crown|48
cover|48|front cover
black leotard|48
clenched teeth|48|gritted teeth|gritting teeth
grabbing another's breast|48|boob grab|breast grab|breasts grab|grabbing breasts
juliet sleeves|48|puffy shoulder long sleeves|puffy shoulders long sleeves
holding cup|48|holding drinking glass|holding glass|holding goblet|holding mug|holding sakazuki|holding teacup
outstretched arms|48|arms outstretched
red bowtie|48
horse tail|48
fellatio|48|blow job|blowjob|felatio|sucking cock|sucking dick|sucking penis
;d|48
pantyshot|48|panchira|panty flash|panty shot
light blush|48
t-shirt|48|t shirt|tshirt
bdsm|48
tassel|48|tassels|tassle
slit pupils|48|cat eyes|snake eyes
lifting own clothes|48|lifted by self
sex from behind|48|from behind position|penetration from behind|taken from behind
holding gun|48
curtains|48|curtain|drapes
gem|48|gems|gemstone|gemstones|jewel|jewels|precious stone|precious stones
underwear only|48
robot|48
on stomach|48|lying on stomach|on belly|on front|prone
knee boots|48|kneeboots|kneehigh boots
shoulder armor|48|shoulder armour
pointing|48
outstretched arm|48|arm outstretched
sneakers|48|tennis shoes
aged down|48|de-aged|younger
hat ribbon|48|hatband|hat ribbons
tiara|48
> <|48|><
girl on top|48|female on top
straight hair|48
katana|48|katanas
knife|48|knives
grey shirt|48|gray shirt|grey blouse
sisters|48
crossover|48
head wings|48|headwings
red footwear|48|red boots|red shoes
breasts out|48|breasts out of clothes|breasts outside
white pupils|48
school swimsuit|48|school swimsuits|/ss|sukimizu|sukumizu
black necktie|48
blue sailor collar|48
rabbit tail|48|bunny tail
animal print|48|animalprint
polka dot|48|polka-dot|polka dots
facing viewer|48
wing collar|48
feathered wings|48|feather wings
multicolored clothes|48|multicolored clothing
hand on own chest|48|hand on chest|hand to chest|hand to own chest
eyewear on head|48|glasses on head|sunglasses on head
yellow background|48|/yellowbg
messy hair|48|bed head|morning hair
short twintails|48|pigtails
fishnets|48|fishnet
strapless leotard|48
bandaid|48|band-aid|band aids|bandaids
bent over|48|bending over|bend over|bent-over
goggles|48
kiss|48|kissing
monster girl|48|monstergirl
green skirt|48
pink dress|48
bat wings|48|batwing
hooded jacket|48
black bra|48
building|48|buildings
extra ears|48|double ears
red background|48|/redbg
clenched hand|48|clenched fist|closed fist|fist
skin fang|48|flesh fang
tan|48|suntan|tanned|tanned skin
puffy long sleeves|48|bishop sleeves|long puffy sleeves
5girls|48|5girl
dog ears|48|african wild dog ears|/dog|dog ear|inumimi
all fours|48|all-fours|hands and knees|on all fours
loafers|48
red jacket|48|red blazer
no pants|48|no skirt|pantless|pantsless|skirtless
demon tail|48|devil tail
staff|48
shaded face|48|shaded eyes|shadow over eyes
brooch|48|broach
group sex|48|fivesome|foursome|groupsex
star (sky)|48|stars (sky)
pink flower|48
undressing|48|strip|stripping|undress
single thighhigh|48|one thighhigh|thighhigh
red nails|48|red fingernails
white ribbon|48
hat bow|48
black belt|48
crossed bangs|48
lingerie|48
striped thighhighs|48
lipstick|48
letterboxed|48|letterbox|letter boxed
veil|48
otoko no ko|48|femboy|otokonoko|trap
bondage|48|tied up (sexual)
china dress|48|cheongsam|chinadress|chinese dress|qipao
towel|47|towels
instrument|47|instruments
polearm|47
hair bobbles|47|ball braids|hair bobble|/hbobbles
night sky|47
knees up|47
cherry blossoms|47|cherry blossom|cherry tree|cherry trees|sakura blossoms
child|47|children|kids
armband|47|arm band|armbands
scar on face|47|facial scar
box|47|boxes
wristband|47|wrist band|wrist bands|wristbands
steam|47
drooling|47
butterfly|47|butterflies
revealing clothes|47|slutty clothing
crescent|47|crescent moon symbol
ribbon trim|47
light particles|47|dust particles
hair over shoulder|47
wind|47|windy
foreshortening|47
candy|47|candies
outside border|47|cropped background|out of border|outside of border
smartphone|47|smart phone
highleg leotard|47
pale skin|47|pale|paleskin
surprised|47|shock|shocked|startled|surprise
couch|47|settee|sofa
^^^|47|/\|/\/\|/\/\/\|realization crown
meme|47
claws|47|claw
scenery|47|scenic
musical note|47|musical notes|music note|music notes
black coat|47
side braid|47
anal|47|anal penetration|anal sex
multiple tails|47|animal tails|multiple tail|multi tail|multitail|multi tails|multitails|tails
adapted costume|47|adapted outfit|/adcos
low ponytail|47
sheath|47
rope|47|ropes
anger vein|47|anger mark
sex toy|47|sex toys
...|47|ellipsis
strapless dress|47|shoulderless dress
lace trim|47
mole under mouth|47
gauntlets|47|gauntlet
toenails|47|toenail
bike shorts|47|biker shorts|spandex shorts|spats
microphone|47|mic
arms behind head|47|hands behind head
pelvic curtain|47|crotch veil|pussy veil|waist veil
grey skirt|47|gray skirt
beard|47
baseball cap|47
breast press|47
holding phone|47|holding cellphone
white sailor collar|47
white pantyhose|47
ejaculation|47|ejaculation between breasts
white sleeves|47
large pectorals|47
casual|47
red neckerchief|47
hakama|47
index finger raised|47|finger raised|raised finger
hood up|47
nature|47
between breasts|47
waist apron|47|half apron
genderswap|47|crossgender|genderbend|rule 63|sex change
cloak|47
cropped jacket|47|bolero
breath|47
purple dress|47
wet clothes|47|wetclothes|wet clothing
dot nose|47
web address|47|url
bridal gauntlets|47|bridal gauntlet
panty pull|47|panties down|panties pull|pantsu pull|pantsupull|panty down|pantypull|/pp
pink panties|47
maid apron|47
male pubic hair|47|pubic hair (male)
cover page|47|book cover
cropped legs|47|cropped feet
logo|47
blue nails|47|blue fingernails
interlocked fingers|47|interlaced fingers|intertwined fingers
twin drills|47|twindrills
string bikini|47
sleeves past fingers|47
buckle|47|buckles
eyeshadow|47|eye shadow
pink nails|47|pink fingernails
hand on own face|47|hand on face|hand to face|hand to own face
outline|47|outlined|outlines
pom pom (clothes)|47|pom pom (clothing)
alternate breast size|47
o-ring|47|o ring
short hair with long locks|47
third eye|47|3rd eye
close-up|47|close up|closeup
yellow bow|47
semi-rimless eyewear|47|half-rim glasses|half rim glasses|semi-rimless glasses|semi rimless glasses
skirt set|47
covering privates|47|covering
areola slip|47|areolae slip
facial|47|cum on face
blue necktie|47
spoken heart|47
glowing eyes|47
androgynous|47|androgyny
peaked cap|47
blouse|47
gold trim|47
eye contact|47
motor vehicle|47
colored sclera|47
neck bell|47|bell choker|bell collar|bellcollar|collar bell|neckbell
breasts apart|47
carrying|47|carry
holding book|47
plate|47|dish|plates
black wings|46|black wing|dark wings
patreon username|46
two-tone background|46|/two-tonebg
jingle bell|46|cat bell|jinglebell|jingle bells|jinglebells
faceless|46|no face
forehead|46
curvy|46|curvaceous|voluptuous
tearing up|46
corset|46
clothes writing|46|clothing writing|text on clothes
brown gloves|46
angry|46|anger|mad
clothing aside|46|clothes aside
dragon horns|46
christmas|46|crhistmas|xmas
hand fan|46|fan|fan (handheld)|fans
single earring|46|one earring
open coat|46
camisole|46
red gloves|46
micro bikini|46|microbikini
blue flower|46
cropped torso|46
spikes|46|spike
restrained|46
mecha|46|mech
wolf tail|46|coyote tail
hair flaps|46
arm at side|46
blue shorts|46
black vest|46
round eyewear|46|circular eyewear|round glasses
striped panties|46|shimapan|stripped panties
green background|46|dark green background|/greenbg|light green background
low-tied long hair|46|long hair tied low
pink shirt|46|pink blouse
pink ribbon|46
bow panties|46|panty bow|ribbon panties
science fiction|46|futuristic|sci-fi|sci fi|scifi
front-tie top|46|front tie top
side slit|46|leg slit
hair rings|46|hair loop|hair loops|hair ring
blue bikini|46|blue bikini bottom|blue bikini top
white skin|46
convenient censoring|46|convenient censorship
side-tie panties|46|himopan|side tie panties
licking|46|lick|licks
paizuri|46|tit fuck|titfuck|titjob
demon wings|46|devil wings
floating|46
black sailor collar|46
happy birthday|46
brown background|46|/brownbg
smoke|46
purple background|46|/purplebg
rifle|46|rifles
armlet|46|arm bracelets|armlets
tentacles|46|tentacle
pink skirt|46
sweater vest|46
veins|46|vein|veiny
clenched hands|46|clenched fists|closed fists|fists
frilled apron|46
:<|46
tsurime|46
desk|46|desks
single glove|46|one glove
green bow|46
cum on breasts|46|cum between breasts|cum on tits|semen on breasts
knee up|46
zipper|46|zippers
skin tight|46|skintight|skintightsuit
freckles|46
high collar|46
full moon|46|fullmoon
mary janes|46
drinking glass|46
ball|46
sleeves rolled up|46|folded sleeves|rolled sleeves|rolled-up sleeves|rolled up sleeves|sleeves folded up|sleeves rolled
spot color|46|spot colors
cowgirl position|46|cowgirl (position)
:p|46|:b
white pants|46
topless male|46|shirtless
pocket|46|pockets
snow|46
beads|46
hair scrunchie|46
dual persona|46
one eye covered|46|covered eye
yellow shirt|46|yellow blouse
dragon girl|46
lace|46
frilled shirt collar|46
finger to mouth|46|finger on lips|finger on mouth|finger to lips
official alternate hairstyle|46|alternate hairstyle (official)
wide hips|46|big hips|large hips
gift|46|gifts|present|presents
lens flare|46|lensflare
half updo|46|half down half up
no headwear|46|hat-less|hatless|no bandana|no hat|no helmet
track jacket|46
pencil skirt|46
strap slip|46
vertical-striped clothes|46|vertical-striped clothing
high heel boots|46|heel boots
hakama skirt|46|hakama
black bowtie|46
toned|46
genderswap (mtf)|46
handgun|46|hand gun|pistol
green jacket|46
clothed female nude male|46|/cfnm|cfnm|clothed female naked male|/nmcf|nmcf|nude male clothed female
!|46|exclamation mark
cake|46
purple bow|46
seiza|46|sitting on knees
heavy breathing|46|panting
blue footwear|46|blue boots|blue shoes
tokin hat|46|tokin
starry sky|46
walking|46
bikini top only|46|bikini top
after sex|46|aftersex
single horn|46|horn
arm behind back|46|hand behind back
white coat|46
asymmetrical legwear|46
wading|46|standing in liquid|walking in liquid
reflection|46
mature male|46|dilf
high-waist skirt|46
fish|46
green dress|46
angel wings|46
between legs|46
furrowed brow|46|furrowed eyebrows
robe|46|robes
alcohol|46
grey jacket|46|gray jacket|silver jacket
frilled bikini|46|frilled bikini bottom
handjob|46|hand job|tekoki
mole on breast|46
clothed sex|46
brown jacket|46|brown blazer
tareme|46
masturbation|46|masturbate|masturbating|onani
black-framed eyewear|46|black-framed glasses
tray|46|platter|serving tray
ribbed sweater|46
cross-laced footwear|46|cross laced footwear
personification|46|anthropomorphism|gijinka
swim ring|46
pendant|46
blood on face|46|bloody face
headset|46
crying with eyes open|46
forest|46|woods
brown pantyhose|46
puffy nipples|46|puffy areolae|puffy nipple
long skirt|46
kemonomimi mode|46
pouch|46|pouches
arm behind head|46|hand behind head
furry female|45|female furry
long fingernails|45|long nails (fingers)
white wings|45
turtleneck sweater|45
sailor dress|45
santa hat|45|christmas hat|stocking cap
goggles on head|45|goggle on head
age difference|45|older on younger
legs up|45
halloween|45
partially submerged|45
@ @|45|al bhed eyes|spiral eyes|swirly eyes
purple skirt|45
black sleeves|45
bulge|45
rain|45|raining
white shorts|45
crossdressing|45|crossdress|crossplay|transvestite
spoken ellipsis|45
raised eyebrows|45
red hat|45
short ponytail|45
curly hair|45|curls
one-hour drawing challenge|45|1draw|wandoro
jitome|45|flat gaze
hand in pocket|45
hand in own hair|45|hand in hair|hand on hair
green shirt|45|green blouse
backlighting|45|backlit|bright background
white hairband|45
legs apart|45
brown skirt|45
hand on another's head|45
yellow flower|45
mature female|45|mature|mature woman|milf
fake tail|45|fake animal tail
bubble|45|bubbles
condom|45|condoms
thong|45|thong panties
red bikini|45|red bikini bottom|red bikini top
futanari|45|dickgirl|futa
out of frame|45
thought bubble|45|thought balloon
cuffs|45|cuff
cigarette|45|cigarete|cigarettes|cigarrete|cigarrette
animal hands|45|animal paws|paw|paws
denim shorts|45|daisy dukes|daisydukes|jean shorts
white bra|45
empty eyes|45|dead eyes
unworn headwear|45|headwear off|headwear removed
yellow ribbon|45
upskirt|45
star hair ornament|45
faceless male|45|mister x
top hat|45|magician hat|tophat
blue pants|45
dress lift|45
belt buckle|45
blue hat|45
pauldrons|45|pauldron|spaulders
flying|45
4boys|45|4boy
red-framed eyewear|45|red-framed glasses|red framed glasses|red-rimmed glasses
epaulettes|45
furry male|45|male furry
striped shirt|45|striped blouse
gym uniform|45|gym clothes
emphasis lines|45
fingering|45|fingers in pussy
white kimono|45|white yukata
red scarf|45
light blue hair|45
broom|45|broomstick
teacup|45|tea cup|teacups
colored eyelashes|45|aqua eyelashes|blonde eyelashes|blue eyelashes|coloured eyelashes|green eyelashes|grey eyelashes|multicolored eyelashes|orange eyelashes|pink eyelashes|purple eyelashes|red eyelashes|silver eyelashes|white eyelashes
ribbon-trimmed sleeves|45
bowl|45|bowls
wide-eyed|45|eyes wide|shocked eyes|wide eyed|wide eyes
dog tail|45|african wild dog tail
6+boys|45|6+boy|6boy|6boys
hat ornament|45
cumdrip|45|cum drip
sports bra|45
school bag|45|schoolbag
asymmetrical bangs|45|asymmetric bangs
stubble|45
:q|45|:9
tanlines|45|tan line|tanline|tan lines
head rest|45|chin rest
plump|45|chubby|muchi
tentacle hair|45
rabbit girl|45
purple flower|45
knees together feet apart|45|knees touching
twins|45
holding umbrella|45|holding parasol
blue bowtie|45
running|45|run
monster|45|monsters
purple shirt|45|purple blouse
multicolored eyes|45
fins|45|fin
braided ponytail|45
shoulder bag|45
winter uniform|45
innertube|45|inner tube|swim ring
rape|45
black serafuku|45
sideburns|45
lolita fashion|45|lolita
drinking straw|45|straw (drinking)
competition swimsuit|45
hands on own hips|45|akimbo|hands on hips|hands on waist
dual wielding|45|double wield|dual wield
mini person|45
buruma|45|bum huggers|bun huggers|running briefs
shirt tucked in|45|tucked in shirt
dog|45|dogs
bandaged arm|45|bandaged arms
doggystyle|45|doggy style
red rose|45
sun hat|45|sunhat
jeans|45|blue jeans
watch|45
doujin cover|45
blue one-piece swimsuit|45|blue swimsuit
spread pussy|45|open pussy|pussy spread|spreadpussy|spread vagina
looking ahead|45
holding staff|45
height difference|45
hairpin|45|hair pin|hairpins
paper|45
contrapposto|45
asymmetrical hair|45
wolf girl|45
legs together|45|knees together|knees together feet together
blurry foreground|45
notice lines|45|realization lines
fur collar|45
reaching|45|reach
cum in mouth|45|cumshot in mouth|oral cumshot|semen in mouth
threesome|45|3p
collared dress|45
sunset|45
mustache|45|moustache
panties under pantyhose|45|panties behind pantyhose|panties below pantyhose|panties underneath pantyhose|panties under pantiehose
straight-on|45|head-on
thighband pantyhose|45
santa costume|45|santa|santa outfit|santa suit
long dress|45
hair down|45|hairdown
dragon tail|45
garter belt|45|/gar|garterbelt
missionary|45|missionary position
hoop earrings|45|hoop earring
long bangs|45
naughty face|45|naughty smile
mouth mask|45|face mask
+ +|45|cross-shaped pupils|star eyes|starry eyes
ass focus|45|pov ass
nontraditional miko|45
torn pantyhose|45
partially fingerless gloves|45|partly fingerless gloves
ghost|45|ghosts
serious|45|stern
white leotard|45
circlet|45
orange background|45|/orangebg
pink lips|45|pink lipstick
poke ball|45|monster ball|pokeball|poke balls|pokeballs
under-rim eyewear|45|under-rim glasses|under rim glasses
black bodysuit|45
dog girl|45
rabbit|45|bunny|rabbits
shield|45|shields
aged up|45|older
mug|45
wooden floor|44|hardwood floor
machinery|44
bouquet|44|bouquets
chinese text|44|chinese
lollipop|44|lolipop|lollipops
injury|44|injured|injuries|wounded|wounds
2koma|44
short eyebrows|44
breastplate|44|breast plate|chest plate|chestplate
white outline|44
mirror|44|mirrors
teddy bear|44|stuffed bear|teddybear
blue theme|44
lantern|44|lanterns
oni|44
skull|44|skulls
rock|44|rocks
double v|44|double peace
impossible clothes|44|impossible clothing
female masturbation|44|masturbation (female)
brown belt|44
paw pose|44|cat pose|dog pose
brother and sister|44
ice|44
black horns|44
smirk|44
enmaided|44
pink jacket|44
bouncing breasts|44
striped bow|44
shawl|44
cleft of venus|44
mini hat|44|minihat|tiny hat
scar across eye|44|eye scar
popsicle|44|icelolly
sheathed|44
pajamas|44|pajama|pyjama|pyjamas
breasts squeezed together|44|breast squeeze|breasts squeeze
open book|44
hand between legs|44|hands between legs
= =|44
bags under eyes|44|dark circles|eyebags|eye circles
abyssal ship|44|shinkaisei-kan
card|44|cards
off-shoulder dress|44
water drop|44|droplet|droplets|rain drop|raindrop|rain drops|raindrops|water droplets|water drops
v arms|44|v-arms
toenail polish|44
sideways glance|44|side glance
sarashi|44|bandage bra|bandagebra
waving|44|wave
shiny clothes|44
glint|44
crystal|44|crystals
striped bikini|44
eyebrows hidden by hair|44|eyebrows behind hair
arms at sides|44
fishnet pantyhose|44
large penis|44|big penis
can|44|cans
fur-trimmed jacket|44|fur-lined jacket
:t|44
stud earrings|44|ear stud|ear studs
stairs|44|stair|staircase|stairway|steps
pink footwear|44|pink boots|pink shoes
upside-down|44|upside down|upsidedown
hug from behind|44|back hug
dragon|44
red cape|44
on floor|44|sitting on floor
snowing|44|falling snow
handbag|44|hand bag|purse
light rays|44
lab coat|44|labcoat
leash|44
blue halo|44
holding flower|44
veiny penis|44
eyeliner|44
object insertion|44|insertion
heart hair ornament|44
pout|44|pouting
minigirl|44|mini girl
forehead mark|44
military hat|44|military cap
pink halo|44
new year|44|newyear|new years
!?|44|!!?|!?!|?!|?!!|interrobang
sign|44|signs
city|44
backless outfit|44|backless|open back
black collar|44
bandaid on face|44
blue skin|44
unworn hat|44|hat off|hat removed
hand on another's shoulder|44
steaming body|44
korean text|44|korean
foot out of frame|44
meme attire|44
yukata|44
adjusting clothes|44
sharp fingernails|44|pointy fingernails
spoon|44|spoons
oekaki|44
motion blur|44
purple nails|44|lavender nails|purple fingernails
ice cream|44|ice-cream|icecream|ice-creams|ice creams|icecreams
chopsticks|44|chopstick
drink|44|beverage|drinks
spear|44|spears
sportswear|44|sports uniform
strawberry|44|strawberries
sand|44
tiles|44|tile
arrow (symbol)|44|directional arrow|directional arrows|directional arrows
low wings|44|hip wings|lower back wings|waist wings
hugging object|44|object hug
borrowed character|44
animal hood|44
blue gloves|44
holding unworn clothes|44|holding clothes
jumping|44|jump
hair behind ear|44
red lips|44|red lipstick
muscular female|44
red hairband|44
animal focus|44
hands in pockets|44
mouse ears|44|nezumimi|rat ears
black cape|44
single side bun|44|side bun
music|44
holding knife|44
fake horns|44
foot focus|44|feet focus|pov feet
blue panties|44
blue kimono|44|blue yukata
bespectacled|44
double-breasted|44
goatee|44
hand on own cheek|44|hand on cheek|hand to cheek
railing|44
chromatic aberration|44
layered sleeves|44
chocolate|44
fork|44
front-tie bikini top|44|front-tie bikini
shrug (clothing)|44|naked shrug
sound effects|44|onomatopoeia|sfx
hat flower|44
butt crack|44|ass crack|buttcrack|posterior cleavage
cum overflow|44|overflow
butterfly hair ornament|44
bow (weapon)|44|bow and arrow
contemporary|44|modern clothing
mountain|44|mountains
nun|44
outstretched hand|44|hand outstretched|hands outstretched|outstretched hands
drawstring|44|drawstrings
;)|44
criss-cross halter|44|criss cross halter
nipple stimulation|44
purple ribbon|44
o o|44|o.o
back bow|44
pasties|44
yellow ascot|44|yellow jabot
arm tattoo|44
visor cap|44
fence|44
page number|44
no nose|44
nurse cap|44|nurse hat
ofuda|44|paper talisman
straw hat|44
branch|44|branches|tree branch
tinted eyewear|44|colored lenses
tabard|44
center frills|44
brown dress|44
fighting stance|44|battle stance
long legs|44
green ribbon|44
white sweater|44
black one-piece swimsuit|44|black swimsuit
sitting on person|44|sitting on
alternate color|44|/ac|/acol|alternate colors|alternative color
smoking|44
large areolae|44|big areola|big areolae|large areola
skirt hold|44|dress hold
grey pants|44|gray pants
pov hands|44|hand pov
interracial|44
black sclera|44
panties aside|44|panty aside
palm tree|44|palm trees
off-shoulder shirt|44
falling petals|44|flying petals|petals in wind
blue leotard|44
beanie|44|toque|tuque
jacket on shoulders|44|coat on shoulders|coat over shoulders|jacket over shoulders
dakimakura (medium)|44|dakimakura
character doll|44
bandana|44|bandanna
crown braid|44
full-face blush|44|full face blush
spaghetti strap|44|spaghetti straps
red vest|44
covering own mouth|44|covering mouth|hands over mouth|hands over own mouth|hiding mouth
underwater|44|under water
realistic|44
tress ribbon|44
hime cut|44|himecut|princess cut
wedding dress|44|weddingdress
holding bag|44|holding backpack|holding purse
hair tie|44|hairtie|hair ties
hair bell|44|bell hair ornament|hairbell|hair bells|hairbells
blunt ends|44
vibrator|44|vibrators
floral background|44|/floralbg|flower background
kneepits|44|knee pit|kneepit
zoom layer|44|zoomlayer
brown shirt|44|brown blouse
facing away|44
flipped hair|44|soto-hane
camera|44
white scarf|44
door|44|doors
bloomers|43
vision (genshin impact)|43
folded ponytail|43
double-parted bangs|43
body fur|43
tracen school uniform|43
frilled shirt|43|frilled blouse
nose|43
smug|43
horizon|43
valentine|43|valentien|valentines|valentine's day|valentines day
apple|43|apples|red apple
dildo|43
heart hands|43
yellow jacket|43
licking lips|43|lip licking
on chair|43
cum on hair|43|cum in hair|semen on hair
orange bow|43
blood on clothes|43|blood-stained clothes|bloody clothes
artist logo|43
android|43|gynoid
size difference|43
reaching towards viewer|43|reaching out
summer uniform|43
blindfold|43|blindfolded
| ||43||| ||
print bikini|43
covered mouth|43|hidden mouth|mouth covered
doll|43|dolls
chibi only|43
black sweater|43
white one-piece swimsuit|43|white swimsuit
suspender skirt|43|jumper skirt
sunflower|43|sunflowers
grabbing from behind|43
anklet|43|ankle bracelet|ankle bracelets|anklets|leg bracelet
pinafore dress|43|jumper
very short hair|43
hair spread out|43
highleg panties|43
tail ornament|43
snake|43|snakes
potted plant|43|potted plants
gag|43
covering breasts|43|breast cover|breast covering|breasts covering|handbra
shota|43
adjusting eyewear|43|adjusting glasses|adjusting sunglasses
pink bikini|43|pink bikini bottom|pink bikini top
sun|43
overalls|43
absurdly long hair|43|extremely long hair|hair past feet
center opening|43|absolute cleavage
headpiece|43
panties around one leg|43|panties around leg|/paol
blanket|43
selfie|43|self shot
antennae|43|antenna
tachi-e|43
mecha pilot suit|43
head out of frame|43|cropped head|eyes out of frame
pleated dress|43
sailor shirt|43
adjusting hair|43
angel|43|angel costume|angels|archangel|tenshi
top-down bottom-up|43|ass-up head-down|face-down ass-up|face down ass up|/tdbu|top-down-bottom-up|top down bottom up
alternate hair length|43|/ahl|alternative hair length
car|43|cars
spread arms|43|arms spread
wand|43|magic wand
hair over eyes|43|hair covering eyes
food on face|43|food on cheek
star-shaped pupils|43
underbust|43
miko|43|shrine maiden
hanging breasts|43|hanging boob|hangingboob
pink bra|43
cross-laced clothes|43|cross-laced clothing
bandeau|43
guitar|43
cropped shirt|43
ship turret|43
brown thighhighs|43
ringed eyes|43
pen|43
white fur|43
partially visible vulva|43
shoulder cutout|43
aircraft|43
gift box|43
holding bottle|43
clock|43|clocks
folding fan|43
card (medium)|43
copyright notice|43|all rights reserved|copyright|trademark notice
ahegao|43
gakuran|43
pixel art|43|sprite
antlers|43
ear covers|43
bookshelf|43|bookcase|bookshelves
brown pants|43
clitoris|43|clit
yokozuwari|43
cabbie hat|43
bound wrists|43|bound hands|hands bound|hands tied|tied hands|tied wrists|wrists bound
microskirt|43
white capelet|43
saliva trail|43|saliva string
huge ass|43|big ass|big butt|thick ass
spoken question mark|43
food-themed hair ornament|43|food hair ornament|food themed hair ornament
zipper pull tab|43
confetti|43
wristwatch|43|wrist watch
silent comic|43
armpit crease|43
leaning back|43
hand on headwear|43|hand on hat
creature|43|creatures
breast pocket|43|chest pocket|shirt pocket
name tag|43|nametag
basket|43
bishounen|43|bishi|bishonen|bishounens
midriff peek|43|belly peek|stomach peek
on couch|43|on sofa
purple jacket|43
arrow (projectile)|43|arrows
emblem|43
food in mouth|43
on head|43
arm warmers|43|armwarmers
scales|43
grey dress|43|gray dress
electricity|43
mask on head|43
wrist scrunchie|43|scrunchie on wrist
arched back|43
symbol in eye|43
drinking|43|sipping
lactation|43|lactating|milk breasts|milking
bush|43|bushes|shrubbery
bikini under clothes|43
tabi|43
black kimono|43|black yukata
gagged|43
bodystocking|43|bodystocking under clothes
cable|43|cables|cord|cords|electrical wire|electric cable
eighth note|43|quaver
green skin|43
petite|43
single bare shoulder|43
checkered clothes|43|checkered clothing
split mouth|43|disconnected mouth
winter clothes|43
geta|43
pool|43|swimming pool
hand on another's face|43
shared bathing|43|2girls1tub|shared bathtub
sailor hat|43|sailor cap
holding fan|43
tube top|43|tubetop
glass|43
onsen|43|hot spring|hotspring|hot springs
bun cover|43|bun covers
holding microphone|43
claw pose|43
feather hair ornament|43|feather in hair|hair feather|hair feathers
inkling|43
classroom|43|class room
petticoat|43
gangbang|43|gang bang|gang rape|gangrape|gang sex|gangsex
holding tray|43
cow print|43|cowprint
holding polearm|43|holding halberd|holding lance|holding naginata|holding spear
halloween costume|43
half gloves|43|short gloves
cheerleader|43|cheergirl
two-tone dress|43
blue hairband|43
fairy wings|43
pom pom (cheerleading)|43|pom-pom|pompom|pom-poms|pom poms|pompoms|pom-pon|pompon|pom-pons|pompons
bird wings|43
toeless legwear|43|toeless socks
retro artstyle|43|oldschool
jack-o'-lantern|43|jack-o-lantern|jack o' lantern|jack o lantern
round teeth|43
candle|43|candles
yellow neckerchief|43
joints|43
heart censor|43|censor heart
purple gloves|43
hand on own chin|43|hand on chin|hand to chin
black hoodie|43
brown hat|43
cow ears|43|ushimimi
lace-up boots|43|laced boots|lace up boots
covered eyes|43|eyes covered
two-sided fabric|43
witch|43|sorceress|witch costume
hair stick|43|hair sticks
anchor symbol|43
habit|43
military vehicle|43
poke ball (basic)|42|poke ball (generic)
japanese armor|42|japanese armour|samurai armor
frog hair ornament|42
print shirt|42|graphic shirt|print blouse
3d|42|3dcg|polygon
vambraces|42|vambrace
gothic lolita|42|gosurori|gothloli
nipple slip|42|nippleslip|nip slip|nipslip
ankle boots|42
back-to-back|42|back to back
other focus|42
controller|42
text focus|42|text
unbuttoned|42
eyeball|42|eyeballs
reading|42
road|42
w|42
silhouette|42
headpat|42|head pat|patting head|petting
school desk|42
blue thighhighs|42
crotch seam|42
holding poke ball|42|holding pokeball
magic|42
balloon|42|balloons
leg lift|42|leg raise|leg raised|raised leg
highleg one-piece swimsuit|42
hands on own face|42|hands on face|hands to face
cityscape|42
bare back|42
red halo|42
flag|42|flags
white cape|42
talking|42
assault rifle|42
limited palette|42|restricted palette
pulling own clothes|42|pulled by self
animification|42
sleeve cuffs|42|cuffed sleeves|cuff sleeve|cuff sleeves|sleeve cuff
red kimono|42|red yukata
open cardigan|42|open sweater
nipple tweak|42|nipple pinch
blue neckerchief|42
lowleg|42
purple bikini|42|purple bikini bottom|purple bikini top
mini crown|42|tiny crown
after vaginal|42
bangle|42|bangles
swimsuit under clothes|42|/suc
+++|42
blue vest|42
hand to own mouth|42|hand on lips|hands to mouth|hands to own mouth|hand to lip|hand to mouth
haori|42
lamp|42|lamps
multiple others|42
id card|42
pocky|42|pepero
tatami|42
blue rose|42
cannon|42|cannons
taut clothes|42|taut clothing
armored boots|42|metal boots
holding instrument|42|holding guitar|holding violin
red choker|42
sample watermark|42|sample
3koma|42
print kimono|42|print yukata
dark blue hair|42
mittens|42|mitts
male underwear|42|underwear (male)
orgasm|42
femdom|42
cow horns|42
hitodama|42|fox fire|soul flame|spirit flame
battle|42
bench|42
fairy|42|faerie|fairies|pixie
ninja|42|kunoichi
green hat|42
duel monster|42
red horns|42
wedding ring|42|wedding band
inverted nipples|42|sunken nipples
patreon logo|42
riding|42
space|42|outer space
disposable cup|42|paper cup|plastic cup|soda cup
beachball|42|beach ball
sundress|42|summer dress|summerdress|sun dress
chibi inset|42
white choker|42
triangle mouth|42
polka dot background|42|/pdbg|polka-dot background|/polkadotbg
fish tail|42|tail fin
nurse|42|nurse outfit|nurse uniform
open fly|42|unbuttoned pants|unbuttoned shorts
fishnet thighhighs|42
horn ornament|42
happy sex|42
forehead jewel|42|forehead gem
undercut|42
open hand|42
tile floor|42
torn thighhighs|42
chestnut mouth|42
headdress|42
wet shirt|42|wet blouse|wetshirt|wet t-shirt
salute|42
fantasy|42
shoulder tattoo|42
gohei|42
white eyes|42
ear ornament|42
hand on own head|42
yellow dress|42
red ascot|42|red jabot
laughing|42|laugh
black border|42
office lady|42|officelady|ol
wide shot|42
scythe|42
brown coat|42
stuffed rabbit|42|stuffed bunny
bucket|42|pail
paw gloves|42
tight clothes|42|tight
purple thighhighs|42
stretching|42|stretch
mechanical arms|42|robot arms|robotic arms
animal costume|42
wind lift|42|ecchi no kaze|skirt blow|windlift
tiger ears|42
looking afar|42
unzipped|42
bridal garter|42|leg garter|thigh garter
holster|42
chinese zodiac|42
scar on cheek|42|cheek scar
bald|42
yellow bikini|42|yellow bikini bottom|yellow bikini top
arm strap|42
yellow halo|42
naked shirt|42|nude shirt
lapels|42|lapel
belly|42
wine glass|42|wineglass
holding animal|42|holding bat (animal)
on ground|42|sitting on ground
key|42|keys
partially unbuttoned|42
highleg bikini|42
precum|42
mechanical halo|42
curled horns|42|curled horn
thighlet|42
blue cape|42
dancing|42|dance
red thighhighs|42
style parody|42
armored dress|42|armoured dress
hands on own chest|42|hands on chest|hands to chest
5boys|42|5boy
triangular headpiece|42
bridal veil|42|wedding veil
paw print|42|pawprint|paw prints|pawprints
indian style|42|agura
invisible chair|42
hip focus|42|hips
star print|42
shibari|42|rope bondage|ropebondage
shade|42
pink kimono|42|pink yukata
animal nose|42
skin-covered horns|42
wince|42|cringe
cum in ass|42|anal nakadashi|semen in anus
red shorts|42
slippers|42|slipper
nipple piercing|42|nipple piercings|pierced nipples
toned male|42
reference sheet|42|character sheet
incest|42
wet hair|42
evil smile|42
frilled bow|42
bandaged leg|42
everyone|42|everybody|group
harness|42
fur-trimmed coat|42
leggings|42
white belt|42
pointless censoring|42|pointless censorship
squiggle|42
alternate eye color|42|/aec|alternative eye color
dark|42
futa with female|42|female on futa|futa on female
dagger|42|daggers
arm under breasts|42
multicolored background|42|colorful background|/multicoloredbg
gyaru|42
:>|42
mismatched legwear|42
disembodied hand|42|detached hand|disembodied hands|disembodied limb|floating hand
presenting|42|sex invitation
cone hair bun|42|hair cones
white collar|42
uneven legwear|42|asymmetrical legwear
own hands clasped|42|clasped hands|hands clasped|hands clasped|locked fingers
green nails|42|green fingernails
red leotard|42
autumn leaves|42|fall leaves
against wall|42
drunk|42
randoseru|42|naked randoseru
holding bouquet|42
air bubble|42
bread|42
scared|42|afraid|dread|fear|terrified
unworn eyewear|42|eyewear removed|glasses off|glasses removed|sunglasses removed
layered dress|42
axe|42|ax
light frown|42
mother and daughter|42
multicolored skin|42
heart of string|42
computer|42
film grain|42|grainy|noise (visual)
black tank top|42
architecture|42
whisker markings|42
bare pectorals|42|bare pecs|pectorals out of clothes
airplane|42|aeroplane|airplanes|plane|planes
bracer|42|bracers
sleeveless turtleneck|42
white tank top|42
bow bra|42
grey skin|42|gray skin
mouse tail|42|rat tail
red panties|42
collared jacket|42
sarong|42|pareo
backless dress|42|open-back dress|open back dress
hip vent|42|hip cutout
waitress|42
tied shirt|42
hugging own legs|42|hugging knees|hugging legs|knee hug|leg hug
split-color hair|42|split hair colors
white ascot|42|white jabot
one breast out|42|breast outside
oil-paper umbrella|42|japanese umbrella|oriental umbrella|paper umbrella|wagasa
teapot|42|tea pot
holding stuffed toy|42|holding plush|holding stuffed animal
pink bowtie|42
red hakama|42
blue scarf|42
field|42
asymmetrical gloves|42
head wreath|42|flower crown
facepaint|42|face paint
navel cutout|42|heart navel cutout
short over long sleeves|42|long sleeves under short sleeves|long under short sleeves|short sleeves over long sleeves|/sols
carrot|42|carrots
strap gap|42
bathing|42
bound arms|42|arms bound|arms tied|tied arms
animal hat|42
under covers|42|in bed|under blanket
layered skirt|42
grey footwear|42|gray footwear|grey boots|grey shoes
happy new year|41
imminent penetration|41|imminent sex
interspecies|41
alternate hair color|41|/ahc|alternate haircolor|alternative hair color
hat feather|41|feather hat ornament|feather in hat
short kimono|41
clothes around waist|41
white rose|41
rabbit hair ornament|41|bunny hair ornament
bedroom|41
weibo watermark|41|weibo username
purple panties|41
frog|41|frogs
purple footwear|41|purple boots|purple shoes
anal object insertion|41|anal insertion|anal object push
colored tips|41|dip-dyed hair|frosted tips
anchor|41
earmuffs|41|earmuff|ear muffs
vampire|41|vampyr
raccoon ears|41|tanuki ears|tanukimimi
snake hair ornament|41
multicolored jacket|41
fox mask|41|kitsune mask
no pupils|41
grabbing own breast|41|self fondle
used condom|41
company name|41
leather|41
scabbard|41|sword sheath
red pants|41
white hoodie|41
sexually suggestive|41|innuendo
ice wings|41
red coat|41
rigging|41
standing sex|41
idol|41
flat cap|41
holding plate|41
condom wrapper|41
green bikini|41|green bikini bottom|green bikini top
bikini skirt|41
string|41|strings
bat (animal)|41|bat|bats
green necktie|41
black cat|41|black cat (animal)
star earrings|41|star earring
snowflakes|41|snowflake
knee pads|41|knee pad|kneepad|kneepads
french kiss|41|tongue kiss
shoulder blades|41
thumbs up|41
>:)|41
grabbing another's ass|41
facial tattoo|41|face tattoo|facial tattoos
watercraft|41
brown sweater|41
public indecency|41|public|public sex
bukkake|41|bukake|bukakke|cum covered|cum everywhere
princess carry|41|bridal carry
halftone|41|halftone texture
pectoral cleavage|41|cleavage (male)|male cleavage
gameplay mechanics|41
no mouth|41
leaf hair ornament|41|hair leaf
covering crotch|41|covering pussy
partially colored|41|partially monochrome
tilted headwear|41
aqua nails|41|aqua fingernails
tail raised|41|raised tail|tail lifted|tail up
face-to-face|41|face to face
naval uniform|41
on one knee|41|genuflecting|kneeling on one leg|one knee
orange shirt|41|orange blouse
pantyhose under shorts|41|legwear under shorts
yellow skirt|41
pumpkin|41|pumpkins
hair slicked back|41|slicked back hair
stitches|41
cross necklace|41
grey shorts|41|gray shorts
annoyed|41|irritated
photo (object)|41|photograph (object)|picture|pictures
headphones around neck|41
shark tail|41
aura|41|ki
purple kimono|41|purple yukata
spoken exclamation mark|41
giant|41
mmf threesome|41|fmm threesome
sack|41
wagashi|41|japanese sweets
fang out|41
brown cardigan|41
hibiscus|41
paintbrush|41|paint brush
constricted pupils|41|contracted pupils|shrunk eyes|shrunk pupils
string panties|41
lolita hairband|41|lolita headband
nervous sweating|41|cold sweat|sweating profusely
animal on head|41
male penetrated|41
anniversary|41
red eyeshadow|41
torii|41|shrine gate|torii (gate)|torii gate
mecha musume|41|mechamusume|weapongirl
hakama short skirt|41|hakama skirt
holding own hair|41|holding hair
holding fruit|41|holding apple|holding peach|holding strawberry
leg ribbon|41
platform footwear|41|platforms|platform shoes
pink hat|41
muneate|41
two tails|41
hair up|41
tiptoes|41|tip-toe|tip toe|tiptoe|tip-toes|tip toes
huge ahoge|41
blue coat|41
open kimono|41|open yukata
ribbon choker|41
rolling eyes|41|eye roll|rolled eyes|rolleyes
hand on own thigh|41
bandaid on leg|41
shimenawa|41|braided rice rope
bad anatomy|41
red skin|41
vines|41|vine
head fins|41|ear fins|fin ears|fish ears|headfins
blue gemstone|41|sapphire (gemstone)
old|41
lace-trimmed bra|41|lace trimmed bra
holding another's wrist|41|grabbing another's wrist|wrist grab
crescent hair ornament|41
imminent kiss|41|almost kiss|incipient kiss
kita high school uniform|41
oversized clothes|41|floppy sleeves|oversized clothing
black scarf|41
casual one-piece swimsuit|41|casual one piece swimsuit|/cops
leg grab|41|grabbing leg
cum on clothes|41|cum inside clothes|cum inside thighhigh|cum on buruma|cum on clothing|cum on hat|cum on panties|cum on pantyhose|cum on shoes|cum on socks|cum on stockings|cum on swimsuit|cum on thighhighs|cum under clothes
belt pouch|41
long sideburns|41
asymmetrical clothes|41|/acl|asymmetrical clothing
vehicle focus|41|tank focus
bath|41|ofuro
yellow necktie|41|gold necktie
white bowtie|41
ffm threesome|41|mff threesome
bead necklace|41
handcuffs|41|handcuff
nosebleed|41|blood from nose|bloody nose|nose bleed
navel piercing|41|bellybutton piercing|navel ring
striped background|41|/stripedbg
pink rose|41
garrison cap|41|pilotka
naked towel|41|nude towel|towel wrap
pov crotch|41
playing instrument|41
brown shorts|41
brothers|41
black neckerchief|41
tea|41
spiked collar|41|spike collar
fat|41|overweight
parasol|41
lace-trimmed panties|41|lace trimmed panties
loose socks|41
shoe soles|41
see-through sleeves|41|transparent sleeves
deep skin|41
over shoulder|41
blue bra|41
frilled hairband|41
strap|41|straps
black capelet|41
aqua necktie|41
glowing eye|41
raglan sleeves|41
striped dress|41
o-ring bikini|41|o ring bikini|ring bikini
micro shorts|41
pubic tattoo|41|crotch tattoo|womb tattoo|womb tattoo
facing another|41
hand on own knee|41|hand on knee
fur-trimmed sleeves|41
one-eyed|41|one eye|one eyed|single eye
plugsuit|41|plug suit|plugsuits
fireworks|41|firework
afterimage|41
nervous|41
sad|41|sadness
in container|41|person in a container
spreading own pussy|41
transparent|41|transparency
doughnut|41|donut|donuts|doughnuts
bow hairband|41|hairband bow
mitakihara school uniform|41
singing|41|sing
magatama|41
tate eboshi|41
heart earrings|41|heart earring
white bodysuit|41
cowbell|41|cow bell
grey sweater|41|gray sweater
kicking|41|kick
cross-section|41|crossection|cross section|crosssection
onee-shota|41|oneshota
peach|41|peaches
diamond (shape)|41|diamonds (card suit)|rhombus
biting|41|bite
house|41|houses
holding gift|41|holding present
tasuki|41|kimono sleeve ties
animalization|41|animalisation
east asian architecture|41|chinese architecture|japanese architecture
neck ring|41
breast sucking|41|breast suck|nipple suck|nipple sucking|sucking breasts|sucking nipples
monitor|41|computer monitor|computer screen
multiple persona|41|quadruple persona|quintuple persona|triple persona
sparkling eyes|41|sparkle eyes
blank eyes|41
coin|41|coins
bathroom|41
falling|41
headscarf|41|head scarf
out-of-frame censoring|41|out of frame censoring
o-ring top|41|o-ring bikini top|o ring top
charm (object)|41|keychain
tiger print|41|tigerprint
undershirt|41
narrow waist|41|slender waist|slim waist|thin waist
crescent moon|41
m legs|41
assertive female|41|assertive
winter|41
puff of air|41|=3
mushroom|41|mushrooms
:/|41|:\
mermaid|41
asymmetrical wings|41
pencil|41
bead bracelet|41
crop top overhang|41
water bottle|41
sitting on lap|41|lap sitting|sitting in lap
pants pull|41|pants down
pantyhose pull|41|pantyhose down|pantyhosepull
sanpaku|41
shackles|41|manacles|shackle
spiked bracelet|41|spiked bracelets
pigeon-toed|41|intoed|pigeon toed|pigeon toes
lineart|41|line art
ear blush|41
purple skin|41
vaginal object insertion|41|vaginal insertion|vaginal object push
green shorts|41
animal collar|41|dog collar|pet collar
unworn shoes|41|shoes off|shoes removed
summer|41
green vest|41
black sports bra|41
dark background|41|/darkbg
x-ray|41|x ray|xray
purple bowtie|41
same-sex bathing|41|shared bathing|shared bathing
hooded cloak|41
playing card|41|playing cards
explosion|41
television|41|television screen|tv
chest hair|41|hairy chest
brick wall|41
kitsune|41
pink theme|41
drink can|41
police|41|cop|police officer
!!|41|!!!|!!!!
maple leaf|41|maple leaves
pointing at viewer|41|pov pointing
badge|41|badges
red capelet|41
blue choker|41
licking penis|41|penis licking
sliding doors|41|sliding door
goat horns|40
tassel earrings|40
crescent hat ornament|40
split|40|splits
green footwear|40|green boots|green shoes
ruins|40|ruin
striped necktie|40|striped tie
arm cannon|40|mega buster|x buster|z buster|zero buster
gym shirt|40
holding chopsticks|40
blue sweater|40
cunnilingus|40|cunilingus|cunillingus|cunnillingus|pussy lick
yellow bowtie|40
braided bun|40
yellow footwear|40|yellow boots|yellow shoes
handheld game console|40|handheld
ears through headwear|40
coat on shoulders|40
food focus|40
holding spoon|40
print thighhighs|40
game controller|40
necktie between breasts|40
folded|40
red theme|40
stool|40
aqua background|40|/aquabg|cyan background
seductive smile|40
picture frame|40|painting frame|photo frame
peeing|40|oshikko|watersports
grey gloves|40|gray gloves
fur-trimmed gloves|40
cutoffs|40
holding fork|40
sunbeam|40|crepuscular rays|god rays|light shaft
one-piece tan|40
red bodysuit|40
chest tattoo|40
leg warmers|40|legwarmers
erection under clothes|40|covered erection
red collar|40
cookie|40|cookies
black suit|40
lace-trimmed legwear|40|lace-trimmed kneehighs|lace-trimmed socks|lace-trimmed thighhighs|lace trimmed thighhighs
bamboo|40
lion ears|40
name connection|40|namesake
greaves|40
asymmetrical docking|40
pink sweater|40
pink gloves|40
two-tone skin|40
body writing|40|text on body|writing on body
symmetrical docking|40|breast to breast|/sd
ribs|40|ribcage
chest jewel|40|chest gem|gem on chest
yellow hairband|40
magic circle|40|magical circle|magical circles|magic circles|mahoujin
leaf on head|40
dappled sunlight|40|komorebi|sunlight through trees
blood on hands|40|blood on fingers|bloody fingers|bloody hands
bonnet|40
latex|40
sleeves past elbows|40
slingshot swimsuit|40|sling bikini|slingbikini|sling swimsuit
lower teeth only|40|lower teeth
holding cigarette|40
camouflage|40|camo|camouflage print
torn shirt|40|ripped shirt|torn blouse
green pants|40
earphones|40
ripples|40|ripple
orange skirt|40
checkered floor|40
birthday|40
cross-shaped pupils|40
pee|40|urine
raccoon tail|40|tanuki tail
no shirt|40|no blouse
floating earring|40|dangle earrings|drop earrings
double penetration|40|doublepenetration|/dp|dp
purple hat|40
zzz|40|z
draph|40|doraf
pink thighhighs|40
aiming|40|pointing bow (weapon)|pointing crossbow|pointing gun
holding can|40
blue hoodie|40
fur-trimmed cape|40
dark persona|40
official style|40
hair censor|40|censor hair
side-by-side|40|side by side
red sweater|40
side braids|40
zouri|40
leaning to the side|40
christmas tree|40
chest harness|40
shorts under skirt|40|bike shorts under skirt|skirt over shorts
huge weapon|40|bfg|huge gun|huge sword|oversized weapon
old man|40
red pupils|40
hammer|40
burger|40|cheeseburger|hamburger
huge penis|40
dripping|40
holding bow (weapon)|40
see-through shirt|40|transparent shirt
shell|40
sakuragaoka high school uniform|40
superhero costume|40|superhero|superheroes
cross hair ornament|40
naked apron|40|hadaka apron|nakedapron|nude apron
multiple rings|40|rings
voice actor connection|40|seiyuu connection|seiyuu joke
braided bangs|40
weapon on back|40|sword on back
babydoll|40
v-neck|40|v neck
syringe|40
cube hair ornament|40|hair cubes
implied sex|40
big hair|40
bear ears|40
heads together|40|head-to-head|head to head
arm guards|40|arm guard|armguards
oversized object|40
trigger discipline|40
pinstripe pattern|40|pinstripe|pinstripes
moaning|40|moan
polka dot bow|40
splashing|40|splash
solid oval eyes|40
chalkboard|40|blackboard
tiger tail|40
holding candy|40
police uniform|40
single sidelock|40
artist self-insert|40|artist self insert
power lines|40|power line
cat boy|40|catboy
yellow sclera|40
mini top hat|40|mini tophat|tiny top hat
ear bow|40
green kimono|40|green yukata
argyle clothes|40|argyle clothing
two-tone shirt|40
smoking pipe|40|pipe|pipe (smoking)
extra arms|40|four arms|multiple arms|polymelia
mouse girl|40|rat girl
electric guitar|40
cherry|40|cherries
off-shoulder sweater|40
multicolored dress|40
manly|40|gar
planet|40|planets
belt collar|40|belt choker|neck belt
fundoshi|40
half up braid|40
purple theme|40
dirty|40
bridge|40
speed lines|40
traditional bowtie|40
clothes grab|40
fake screenshot|40|fakeshot
holding card|40|holding cards|holding playing card
insect wings|40
foreskin|40|uncircumcised
brown vest|40
submachine gun|40
lamppost|40|lamp-post|lamp post|street lamp|streetlamp|street light|streetlight|street lights|streetlights
hooded coat|40
biceps|40
fringe trim|40|fringe
star hat ornament|40
rainbow|40|rainbows
genderswap (ftm)|40
grey thighhighs|40
low twin braids|40
sleeveless jacket|40
tunic|40
floppy ears|40
watermelon|40|watermelons
shark girl|40
fur-trimmed capelet|40
rice|40|gohan
cow girl|40|cowgirl
gold|40
long braid|40
jumpsuit|40|coveralls
monster boy|40
bikini armor|40
bathtub|40|bath tub
holding wand|40
aqua bow|40
saucer|40
scissors|40|scissor
male swimwear|40|swimwear (male)
torso grab|40|hip grab|waist grab
hair over breasts|40|hair on breasts
bra lift|40|bralift
toned female|40
skirt pull|40
arm ribbon|40
knees|40|knee
miqo'te|40
breast rest|40
sheet grab|40|grabbing sheet
shoulder pads|40|shoulder pad|shoulderpads
gap (touhou)|40
green gloves|40
yin yang|40|ying-yang|ying yang|yin-yang|yinyang
;o|40
:||40
sandwiched|40
female ejaculation|40|squirting (sex)
checkered background|40|/checkbg|/checkeredbg|/ckbg
ooarai school uniform|40
bare tree|40|dead tree
extra eyes|40|multiple eyes
leg tattoo|40|thigh tattoo
female orgasm|40
white camisole|40
heart cutout|40
coffee|40
official alternate hair length|40|alternate hair length (official)
fur-trimmed dress|40
tail wagging|40|tail wag|wagging|wagging tail
white neckerchief|40
stomach bulge|40
horse|40|horses
open vest|40
mismatched pupils|40|asymmetrical pupils
shy|40
baseball bat|40|bat (baseball)
holding paper|40
1990s (style)|40|90's|90s
shouting|40|shout|yelling
sheep horns|40|ram horns
sleepy|40
frilled choker|40
mountainous horizon|40
tying hair|40
striped pantyhose|40
iron cross|40
whistle|40
beer|40
yawning|40|yawn
detached wings|40|floating wings
0 0|40
trait connection|40
sweater dress|40|sweaterdress
motorcycle|40|motorbike
gigantic breasts|40|gigantic breast
object on head|40
futon|40
no eyes|40
star in eye|40|stars in eye
soaking feet|40
pink hairband|40
wardrobe malfunction|40|/wm
bikini pull|40|bikini down
cyborg|40|cyborgs
very dark skin|40|ebony
monocle|40
egg|40|eggs
tank|40|main battle tank|tanks
showgirl skirt|40
hands on own cheeks|40|hands on cheek|hands on cheeks|hands to cheek|hands to cheeks
brown fur|40
scroll|40
race queen|40|racequeen
torpedo|40
cooking|40
jaggy lines|40|jaggy line
standing split|40
white necktie|40
reverse cowgirl position|40|reverse cowgirl
heart ahoge|40
feeding|40
purple necktie|40
bobby socks|40
broom riding|40|broomriding|riding broom|sitting on broom
yellow gloves|40
cushion|40
sakazuki|40|sake dish
erune|40|erun (granblue fantasy)
floating object|40
yellow nails|40|yellow fingernails
skeleton|40
single sock|40|one sock
bikini bottom only|40|bikini bottom
lanyard|40
shelf|40|shelves
hachimaki|40
ranguage|40|faux finnish|faux greek|flench|gelman|nihawngo|ratin
heart brooch|40
plaid vest|40
tape|40
torogao|40
bruise|40|bruised|bruises
pearl necklace|40
infection monitor (arknights)|40|oripathy monitor (arknights)
navel hair|40
arm garter|40
frilled panties|40
print gloves|40
single shoe|40|one shoe
rimless eyewear|40|rimless glasses
content rating|40|age rating|rating
dolphin shorts|40
faceless female|40
wine|40
clipboard|40
doll joints|40|ball joints|dolljoints
blue sleeves|40
holding hat|40
sniper rifle|40
book stack|40|stacked books
topknot|39|top knot
pink choker|39
looking at object|39
long coat|39|longcoat
black tail|39
hair pulled back|39
two-tone fur|39
flower field|39
expressions|39|facial expressions
frilled bra|39
suit jacket|39|dress jacket
pillar|39|pillars
short necktie|39|mini necktie
glaring|39|glare
flat color|39|flat colors
holding ball|39
white wrist cuffs|39
bandaid on nose|39
mind control|39|brainwashing
giantess|39
flag print|39
vertical-striped thighhighs|39
digimon (creature)|39
untied bikini|39
spoken musical note|39|spoken note
blue butterfly|39
ball gag|39|ballgag
fox shadow puppet|39|fox hand sign
unworn panties|39|panties off|panties removed
halter dress|39
cardboard box|39|danbooru
single wing|39|one wing
green theme|39
green panties|39
animal ear headphones|39
torn pants|39|ripped pants
kariginu|39
d:|39
hanfu|39
waist cape|39
planted|39|planted weapon
black blindfold|39
orange flower|39
body markings|39
nekomata|39
cum string|39|cumstring|cum trail
stirrup legwear|39
tomboy|39
red gemstone|39|ruby (gemstone)
print dress|39
vertical-striped shirt|39|vertical-striped blouse
blinking|39|blink
tile wall|39
2others|39
cross earrings|39
beach umbrella|39
plaid shirt|39|plaid blouse
the pose|39
holding pen|39
dougi|39|fighting kimono|gi
between fingers|39
pregnant|39
curtained hair|39|ribbon bangs
prosthesis|39|prosthetic limb
jester cap|39|jester hat
heart print|39
robot joints|39
crack|39|cracked|cracks
hand on own stomach|39|hand on belly|hand on own belly|hand on stomach
striped bowtie|39
nightgown|39|night dress|nightdress|night gown|nightie|nighty
unworn skirt|39|skirt off|skirt removed
photo background|39|anime in real life|/photobg
fucked silly|39
tail bow|39
weapon over shoulder|39
clothed male nude female|39|clothed male naked female|/cmnf|cmnf|/nfcm|nfcm|nude female clothed male
plaid bow|39
bestiality|39|beastiality|zoophilia
american flag|39
track suit|39|tracksuit
green bowtie|39
merry christmas|39|merry xmas
poolside|39
street|39
lily (flower)|39|lillies
reclining|39|recline
punching|39|punch
material growth|39
solid circle eyes|39
chest sarashi|39|sarashi (chest)
meat|39
tentacle sex|39
utility pole|39|power pole|telephone pole
blue bodysuit|39
blood splatter|39|blood spatter
adjusting headwear|39|adjusting hat
shirt pull|39
feet up|39
red eyeliner|39
frilled hair tubes|39
popped collar|39|collar up
pillow hug|39
holding camera|39|holding camcorder
print panties|39
yellow sweater|39
jiangshi|39|chinese vampire|geung si|kyonshii
flower knot|39
two-tone jacket|39
lap pillow|39|head in lap|head on lap|hizamakura|lappillow
heart pasties|39
purple lips|39|lavender lipstick|purple lipstick
laptop|39
orange jacket|39
evening|39
weibo logo|39
white bloomers|39
asymmetrical sleeves|39
multiple hair bows|39
bride|39
dog tags|39|dog tag|dogtag|dogtags
grey vest|39|gray vest
cowboy hat|39
octoling|39
bound legs|39
whiskers|39|whisker
orb|39|orbs|sphere
bokeh|39
dress bow|39|bow dress
drop shadow|39
footjob|39|ashikoki
leotard under clothes|39
broken|39
faulds|39
humanization|39
linea alba|39
recording|39|filming
mandarin collar|39
mismatched gloves|39
anchor hair ornament|39
internal cumshot|39|cum in uterus|internal|semen in uterus
chain-link fence|39|chain link fence|chainlink fence
black skin|39
vase|39
suitcase|39
cow print bikini|39
brown bow|39
uwabaki|39|indoor shoes (japanese)
paper lantern|39
open hoodie|39
toeless footwear|39|open toe shoes|toeless boots|toeless shoes
playing games|39|gaming|girls playing games|playing game|playing video games
streaming tears|39
multicolored nails|39|mismatched nail polish|multicolored fingernails|multicolored nail polish
military jacket|39
swivel chair|39
competition school swimsuit|39
single leg pantyhose|39|single legging|single pantyhose leg
black flower|39
red bra|39
engrish text|39
black bag|39|black backpack
downblouse|39|down blouse
grey pantyhose|39|gray pantyhose
sailor senshi uniform|39
single mechanical arm|39|mechanical arm|robot arm|robot arms|robotic arms
xd|39
partially unzipped|39
red wings|39
perspective|39
company connection|39|studio connection
pinky out|39|extended pinky|raised pinky
bra visible through clothes|39|bra through clothes
earclip|39|ear clip
holding lollipop|39
mouse (animal)|39|mice|mouse|rat
hand on another's cheek|39
frilled thighhighs|39
demon boy|39|incubus
cake slice|39|slice of cake
sweater lift|39
waist bow|39
river|39
front ponytail|39
sepia|39
pink necktie|39
striped socks|39|striped kneehighs
3:|39
artistic error|39|error
hand on own ass|39|hand on ass
yukkuri shiteitte ne|39|take it easy|yukkuri
over-kneehighs|39
twisted torso|39
two-tone eyes|39
cum on ass|39|semen on ass
frilled collar|39
shopping bag|39|shopping bags
skull hair ornament|39
black fur|39
bra strap|39
falling leaves|39|blowing leaves|flying leaves|leaves in wind
\m/|39
raised eyebrow|39
explosive|39|explosives
father and daughter|39
skyscraper|39
white robe|39
blue socks|39|blue kneehighs
husband and wife|39
turn pale|39|pale face
knight|39
train interior|39|inside train
dango|39
teardrop|39
sake|39
orange dress|39
notched lapels|39
interface headset|39
forehead protector|39
flower-shaped pupils|39|flower shaped pupils
castle|39
plaid scarf|39
covering face|39|hiding face
mouth drool|39
holding removed eyewear|39|holding eyewear|holding glasses|holding sunglasses
grey coat|39
gradient eyes|39
black cloak|39
blue fire|39|blue flame
long eyelashes|39
multiple horns|39
grabbing another's hair|39|hair pull|pulling another's hair
exhibitionism|39
pink skin|39
oripathy lesion (arknights)|39|ore lesion (arknights)
take your pick|39
uterus|39|womb
cow tail|39
pun|39
purple bra|39
bandaged hand|39|bandaged hands
full armor|39
ice cream cone|39|ice-cream cone|icecream cone|ice-cream cones|ice cream cones|icecream cones
black ascot|39|black jabot
loincloth|39|loin cloth
multicolored bikini|39
pointy hair|39
noodles|39|noodle
barbell piercing|39
thigh holster|39
shushing|39|shh|shush|silence gesture
costume switch|39|costume swap|exchanging clothes|outfit switch
whip|39|whips
pervert|39
cane|39|walking stick
medium skirt|39
see-through cleavage|39
fat man|39
alien|39
chess piece|39
beamed eighth notes|39|beamed quavers
yellow fur|39
tokiwadai school uniform|39
girl sandwich|39
presenting armpit|39
button gap|39
brown bag|39|brown backpack|brown handbag
school chair|39
taut shirt|39|taut blouse
taking picture|39
dragon wings|39
fox|39|foxes
wolf|39
bow-shaped hair|39|bow by hair|bow hair
firing|39|gunfire|shooting
open hands|39
pink neckerchief|39
skinny|39|slender|thin
aiguillette|39|aiguillettes
horn ribbon|39|horn ribbons
projectile cum|39
;p|39
red sleeves|39
low-braided long hair|39
shiny pokemon|39
white vest|39
shorts pull|39|shorts down
print pantyhose|39
waves|39
bandaid on knee|39
bird tail|39
footwear bow|39|boot bow|bow footwear|shoe bow
frilled hat|39
animal on shoulder|39
arm belt|39
hatching (texture)|39
penguin|39|penguins
albino|39
fur hat|39
open collar|39
panty peek|39
waistcoat|39|waist coat
mixed-sex bathing|39|coed bathing|mixed bathing
blue capelet|39
notebook|39
blood from mouth|39|bloody mouth|mouthbleed
grey hoodie|39|gray hoodie
boy on top|39|guy on top|male on top
onigiri|39|rice ball|riceball
thighhighs under boots|39
family|39
thong bikini|39
squeans|39|sleep bubble
on grass|39
heart-shaped food|39
water gun|39|squirt gun|watergun|water pistol
autumn|39|fall (season)
multiple belts|39
beer mug|39
unworn clothes|39|clothes off|clothes removed|undressed
covered collarbone|39
karakasa obake|39|karakasa|karakasa-obake|kasa-obake|kasa obake
cum on tongue|39
time paradox|39
grapes|39|grape
snout|39
suggestive fluid|39|ambiguous white liquid
squatting cowgirl position|39
purple leotard|39
scar on chest|39|chest scar
fur-trimmed headwear|39|fur-trimmed hat
hand on another's chin|39|finger to another's chin
lowleg panties|39|low-leg panties|low leg panties
grey cardigan|39
twilight|39
poster (object)|39
bone|39|bones
amputee|39
backboob|39|back boob
baggy pants|39
coffee mug|39
blue buruma|39
large bow|39
obijime|39
kotatsu|39
holding broom|39
arthropod girl|39|bug girl|buggirl|insect girl
holding shield|39
dressing|39
scar on arm|39|arm scar
purple pantyhose|39
idol clothes|39
pink cardigan|39
microphone stand|39
holding bowl|39
bra pull|39|bra down
half-closed eye|38
heart in eye|38
zombie|38|zombies
nervous smile|38
unmoving pattern|38|unmoving plaid
heart-shaped box|38|heart box
orange (fruit)|38|orange|orange (food)|oranges
body blush|38
crotchless|38|crotchless clothes|crotchless clothing
rose petals|38
energy|38
bubble skirt|38|puffy skirt
maebari|38
blood on weapon|38|bloody sword|bloody weapon
old school swimsuit|38
hot|38
sideways mouth|38|cheek mouth|side mouth
number tattoo|38
dog boy|38|dogboy
paper fan|38
fedora|38
yandere|38
damaged|38|damage
convenient leg|38
unconventional maid|38
carrying person|38|person carrying
bursting breasts|38
bird ears|38
anal beads|38|analbeads
armpit hair|38
chaldea uniform|38
fat mons|38|mons pubis
striped skirt|38
otonokizaka school uniform|38
barcode|38|bar code
elbow rest|38
lightning|38
waking up|38
bicycle|38|bike
spoken blush|38
disembodied penis|38|magic penis
revolver|38
back cutout|38|back opening|heart back cutout
leather jacket|38
mobile suit|38
blue ascot|38|blue jabot
blue wings|38
2000s (style)|38
money|38|cash
hands on own knees|38|hands on knees
red buruma|38
track pants|38|jogging pants
kitchen|38
lightning bolt symbol|38|denpa|electricity symbol|lightning bolt|lightning bolts
still life|38
ambiguous gender|38
pussy peek|38|partially visible vulva
red sash|38
pointing at self|38
pole|38
green halo|38
tail ribbon|38
midair|38
on desk|38|sitting on desk
hasu no sora school uniform|38|hasunosora school uniform
dark elf|38|drow
nintendo switch|38
blue belt|38
frilled gloves|38
tassel hair ornament|38|hair tassel
polka dot panties|38|polka-dot panties
diagonal-striped clothes|38|diagonal-striped clothing
cat hair ornament|38
demon|38|demons|devil
netorare|38|ntr
armpit peek|38
striped jacket|38
wine bottle|38
hairy|38
yellow shorts|38
red belt|38
breast envy|38
metal collar|38
striped scarf|38
medium dress|38
black mask|38
strap pull|38
female pervert|38
single elbow glove|38|one elbow glove
green gemstone|38|emerald (gemstone)
multiple moles|38
grabbing own ass|38
slime (substance)|38|goo|slime
towel around neck|38|towel on shoulders
diagonal bangs|38
radio antenna|38
multiple wings|38|extra wings
orange bikini|38|orange bikini bottom|orange bikini top
grey hat|38
elbow pads|38|elbow pad
two-tone gloves|38
machine gun|38|general-purpose machine gun|machinegun
sagging breasts|38
striped ribbon|38
arm hair|38|hairy arms|hairy forearms
peeking out|38|a master is out|peeking around corner
romaji text|38|romaji|romanji
uneven eyes|38
unworn jacket|38|jacket off|jacket removed
hand on own arm|38
starfish|38
chick|38|baby bird|chicks
policewoman|38|police-woman|police woman
layered clothes|38|layered clothing
crow|38|raven (animal)
clone|38|clones
beard stubble|38
spring onion|38|leek|leek|negi|scallion
print skirt|38
unsheathing|38
statue|38
torn dress|38|ripped dress
crazy eyes|38
grey sailor collar|38
throne|38
leaning on person|38|leaning on another
gradient sky|38
ship|38|ships
locker|38|lockers
holding strap|38
against glass|38
holding own arm|38|grabbing own arm|holding arm
cable knit|38
looking at penis|38
purple hairband|38
dimples of venus|38
kote|38
cow print thighhighs|38
crowd|38
gold earrings|38
double handjob|38
heart necklace|38
ladle|38
v over eye|38
wet panties|38|drenched panties|/wp
loose necktie|38|loose tie
evil grin|38
braided hair rings|38|looped braids
musical note hair ornament|38|bass clef hair ornament|fortissimo hair ornament|treble clef hair ornament
unworn mask|38|mask off|mask removed|unmasked
heart choker|38
winter coat|38|winter jacket
muted color|38|muted colors
red headband|38
holding towel|38
animal ear piercing|38
holding box|38
pointing up|38|pointing skyward|pointing to the sky
holding mask|38
forked eyebrows|38
armchair|38
reverse trap|38
cowlick|38
red scrunchie|38
closed umbrella|38
holding axe|38
hydrangea|38|hortensia (flower)|hydrangeas
single sleeve|38|one sleeve
heart-shaped chocolate|38|chocolate heart
long tongue|38
thank you|38|arigatou|thanks
three quarter view|38
arm around shoulder|38
road sign|38|roadsign|street sign|traffic sign
butterfly wings|38
bikini bottom aside|38|bikini aside
stick|38
crotch|38
fox boy|38
no socks|38
holding pom poms|38
boat|38
mole on neck|38
bike shorts under skirt|38
quiver|38
gears|38|cog|cogs|gear
black armor|38
school|38
power armor|38|power armour|powered armor|powered armour
hypnosis|38|hypnotism
stomach tattoo|38
kissing cheek|38|cheek kiss|cheek kiss|kiss on cheek
food print|38
sleeveless kimono|38
male masturbation|38|masturbation (male)
crab|38|crabs
arms around neck|38|neck hug
ringlets|38
jacket partially removed|38
median furrow|38
horror (theme)|38|creepy|scary
coattails|38
purple rose|38
mini wings|38|small wings|tiny wings
white horns|38
reverse grip|38
stand (jojo)|38
defeat|38
white feathers|38
rectangular eyewear|38|rectangular glasses
greyscale with colored background|38
trading card|38|trading cards
black robe|38
heart-shaped eyewear|38|heart-shaped glasses|heart-shaped sunglasses
green sailor collar|38
chain necklace|38
wing hair ornament|38
tengu-geta|38
red sailor collar|38
bandaid on cheek|38
thigh grab|38
star symbol background|38
partially undressed|38
painting (object)|38
heart background|38|/heartbg
album cover|38|album|cd cover|disc cover
pouring|38
computer keyboard|38|keyboard (computer)
gradient clothes|38
viewfinder|38|camcorder interface|camera frame
oppai loli|38
multiple 4koma|38
hairpods|38
hose|38|water hose
robot ears|38
stage|38
baby|38
landscape|38
furry with non-furry|38
earpiece|38
holding scythe|38
lifting person|38|lifting another
hands in hair|38
snowman|38
energy sword|38|beam saber|beam sword|light sword
steepled fingers|38
winged arms|38|arm wings
tower|38
open door|38
jar|38
poking|38|poke
pink scarf|38
condom in mouth|38
hooded capelet|38
spread anus|38|anus spread|anus spreading
scene reference|38
planted sword|38|sword in ground
thorns|38
pink shorts|38
hand on another's back|38
alternate universe|38|what if
garreg mach monastery uniform|38
pirate hat|38
letter|38
imagining|38|day dreaming|daydreaming|imagination
yellow theme|38
soap bubbles|38|suds
office chair|38|computer chair
mother and son|38
pocket watch|38|pocketwatch
tablet pc|38
backwards hat|38|cap backwards|hat backwards
breast suppress|38
suction cups|38
holding drink|38
green cape|38
lock|38
naked ribbon|38|nakedribbon|nude ribbon
orange bowtie|38
danmaku|38
high-waist shorts|38
reverse outfit|38
locked arms|38|arm around another's arm|arm in arm|arm lock|arms linked|interlocked arms|linked arms
multi-tied hair|38
ears down|38
waterfall|38
v-fin|38
pubic hair peek|38
leaf print|38|leaf-pattern stripe
knees to chest|38|knees-on-chest|knees on chest
grey halo|38
business suit|38
sidelighting|38
fur-trimmed boots|38|fur-lined boots
flip-flops|38|flip flops|flipflops
red rope|38
wrist ribbon|38
side cutout|38
gym shorts|38
pink pupils|38
gourd|38
animal feet|38
yellow scarf|38
unbuttoned shirt|38
orange necktie|38
doorway|38
arm rest|38
brown scarf|38
wolf boy|38
bear|38
tiger girl|38
mechanical wings|38
neck tattoo|38
puddle|38
surgical mask|38|medical mask
anal tail|38|butt plug tail
red sclera|38
no nipples|38|nippleless
shop|38|shops|store
trench coat|38|trenchcoat
raccoon girl|38|tanuki girl
carrot hair ornament|38
black corset|38
orange ribbon|38
colorful|38
single detached sleeve|38
blue overalls|38
death|38|dead
silk|38
green sweater|38
towel on head|38
toilet|38
macaron|38
hand on another's arm|38
deep penetration|38|balls deep
halftone background|38|/halftonebg|/htbg
wedgie|38
underboob cutout|38
colored pubic hair|38
orange sky|38
shooting star|38|shooting stars
serval print|38
animal ear hairband|38
purple sleeves|38
penis on face|38
asymmetrical footwear|38
turning head|38
one-piece swimsuit pull|38|one-piece swimsuit down|swimsuit down|swimsuit pull
multicolored skirt|38
lion girl|38
clover|38
circle|38|circles
flaccid|38|limp penis
fusion|38
super crown|38
pentagram|38
purple vest|38
blowing bubbles|38|bubble blowing
bullet|38|bullets
dark nipples|38
o-ring choker|38
lion tail|38
ankle socks|38
hair beads|38
1980s (style)|38|80's|80s
lemon|38|lemons
goth fashion|38|goth|goth girl|gothic
cat paws|38|cat gloves
black halo|38
dragon boy|38
argyle background|38|/argbg|/argylebg|diamond background
reverse bunnysuit|38
lower body|38
pink leotard|38
abstract background|38|/abstractbg
reference inset|38
spread ass|38
>:(|38
sitting on throne|38
floating clothes|38|blowing clothes
breast lift|38
dress pull|38
improvised gag|37
orgy|37
jacket around waist|37
2023|37
cat ear headphones|37
paizuri under clothes|37
command spell|37
leg hair|37|hairy thighs
assault visor|37
toe scrunch|37|clenched toes|curled toes|toe curl|toe-scrunch
prosthetic arm|37|artificial arm
dragon print|37
blue serafuku|37
taur|37
shore|37|coast|shoreline
averting eyes|37
multiple earrings|37
scar on nose|37|nose scar
dot mouth|37
tight pants|37
too many|37
impossible shirt|37
purple pants|37
lake|37
orange nails|37|orange fingernails
black camisole|37
strapless bikini|37
green scarf|37
pince-nez|37|pince nez
see-through silhouette|37
imminent vaginal|37
vertical-striped dress|37
beak|37
imminent rape|37|about to be raped
mole on thigh|37
opaque glasses|37
trident|37
tomoe (symbol)|37
fighting|37|fight
medical eyepatch|37
multicolored wings|37
black headband|37
tomato|37|tomatoes
diamond button|37|diamond shaped buttons
bodypaint|37|body paint
american flag print|37
spider web|37|cobweb|cobwebs|spiderweb|spider webs|spiderwebs|web
mandarin orange|37|clementine|mandarin|mikan|tangerine
:>=|37|blowjob face|vacuum fellatio
holding another's arm|37|arm holding
white veil|37
dancer|37
arm hug|37|hugging arm
soul gem|37
after anal|37
test tube|37
milk|37
bustier|37
tie clip|37|necktie clip|necktie pin|tie pin|tie tack
2022|37
hands on another's face|37
teamwork (sexual)|37
yellow panties|37
flashing|37
single hair intake|37|single hair vent
bandaids on nipples|37|bandaid on nipple|bandaid on nipples|bandaids on nipple
tissue box|37|tissuebox
purple choker|37
spider lily|37|higanbana
middle finger|37|flipping off|the finger
arms under breasts|37
plaid dress|37
cat cutout|37
envelope|37
green coat|37
library|37
kogal|37
holding dagger|37
anus peek|37|partially visible anus
nude cover|37
rose print|37
grid background|37|tile background
purple wings|37
quad tails|37
eye mask|37|eyemask
penis awe|37|cock shock
shotgun|37
pillarboxed|37|pillarbox
red armband|37
lowleg bikini|37
spotlight|37
roswaal mansion maid uniform|37
cat lingerie|37|cat keyhole bra
two-tone skirt|37
after fellatio|37|after blowjob
sailor|37|sailor suit|sailor uniform
breast curtains|37
text background|37|background text
thong leotard|37
bat print|37
whistle around neck|37
leopard print|37|leopardprint
tail through clothes|37|tail cutout|tail slit clothes
loose hair strand|37
spacesuit|37
unsheathed|37
orange footwear|37|orange boots|orange shoes
hand on another's chest|37
fog|37|mist
ribbed shirt|37
leotard aside|37
blue scrunchie|37
lying on person|37
egg vibrator|37|bullet vibrator|egg vibrators
reverse suspended congress|37|reverse stand and carry
glowing weapon|37
transformation|37|transforming
flower wreath|37
brand name imitation|37|brand name parody
earth (planet)|37|earth
flexible|37
diamond-shaped pupils|37
vegetable|37|vegetables
ancient egyptian|37|egyptian
father and son|37
torn skirt|37|ripped skirt
miniboy|37
yellow pupils|37
violin|37
w arms|37
crescent pin|37|crescent moon pin
okobo|37
food on body|37
leaning|37
aqua bowtie|37
sideless outfit|37
tiger|37
??|37|???
spoken squiggle|37
octopus|37
colored tongue|37
assisted exposure|37
black lips|37|black lipstick
swimsuit aside|37
fishing rod|37|fishing pole
grey socks|37|grey kneehighs
cum pool|37|cumpool
blue fur|37
mask pull|37
pom pom hair ornament|37|hair pom pom
tsundere|37
paint splatter|37
gloom (expression)|37|gloomy
pizza|37
biting own lip|37|lip bite|lip biting
bandage over one eye|37|bandaged eye|bandages over one eye|/booe
paper bag|37
in-franchise crossover|37|series connection
harpy|37
bolt action|37|bolt-action
breast tattoo|37|tattooed breast
constellation|37|constellations
egasumi|37
holding pokemon|37
spread toes|37|toe-spread
fisheye|37
domino mask|37
unaligned breasts|37
shide|37
duck|37
spacecraft|37|space craft|space ship|spaceship
drum|37|drums
scope|37|sniper scope
kyuubi|37|kumiho|nine-tailed fox
non-humanoid robot|37
cage|37
small horns|37
cheek-to-cheek|37|cheek to cheek
see-through dress|37
chewing gum|37|bubble gum|bubblegum|gum
rapier|37
cat hood|37|cathood
butt plug|37|anal plug|buttplug
rubber duck|37|rubber duckie|rubber ducky
irrumatio|37|facefuck|face fucking|forced blowjob|forced fellatio
hands on another's shoulders|37
deepthroat|37
aqua shirt|37|aqua blouse
polka dot bikini|37|polka-dot bikini
teacher|37|sensei
framed breasts|37
yellow cardigan|37
finger gun|37
no pussy|37|missing pussy|missing vagina|no vagina|novagina
pumps|37
frilled pillow|37
swimming|37
novelty censor|37
very sweaty|37
cow print gloves|37
thinking|37
yellow kimono|37|yellow yukata
sandwich|37|sandwiches
goggles on headwear|37|goggles on hat|goggles on helmet
beer can|37
kunai|37
hand under clothes|37|hands under clothes
seagull|37|gull|seagulls
bleeding|37
folded fan|37|closed fan
diagonal-striped necktie|37
upright straddle|37
sheep|37
flower earrings|37|flower earring|rose earrings
gloved handjob|37
remote control|37|remote|remote controller
brown horns|37
arm around waist|37
yellow rose|37
bikini top lift|37|bikini lift
4-finger heart hands|37|4-fingers heart hands
soccer uniform|37
collared coat|37
white headband|37
holding leash|37
ceiling|37
wizard hat|37
big belly|37|large belly
showering|37
lance|37
pawpads|37|toe beans
parfait|37
looking at animal|37
bone hair ornament|37
triangle|37
debris|37
checkered skirt|37
frilled one-piece swimsuit|37
flight deck|37
white cat|37
crossed ankles|37
demon slayer uniform|37
rabbit pose|37|bunny pose
gaping|37|gape
spoken interrobang|37
sushi|37
huge nipples|37|large nipples
milestone celebration|37|followers|hit|hits|kiriban
updo|37
subtitled|37|subtitles
white cloak|37
christmas ornaments|37|bauble (christmas)
ear ribbon|37|animal ear bow|ear bow
yellow hat|37
candy apple|37|candied apple|toffee apple
two-sided cape|37
chicken|37|chickens
shrine|37|jinja
long pointy ears|37
talons|37
banana|37|bananas
red moon|37|blood moon
blue pantyhose|37
grey sky|37
virgin killer sweater|37
sleeves pushed up|37
feather boa|37|boa
furisode|37
letterman jacket|37|varsity jacket
2021|37
happy halloween|37
inverted bob|37
game console|37|video game console
no legwear|37
piggyback|37|carrying on back
glowstick|37|glow stick|light stick
wrench|37|spanner
sheep ears|37
defloration|37|virgin
surreal|37
purple cape|37
single ear cover|37
\||/|37|middle and ring fingers together|open \m/
reindeer antlers|37
rooftop|37|roof
humanoid robot|37
bikini tan|37
hand on another's thigh|37
grey panties|37|gray panties
staring|37|stare
pussy juice trail|37|pussy juice string
holding flag|37
clothed pokemon|37|hatted pokemon
map|37
feather hair|37|head feathers
horizontal pupils|37|frog eyes|goat eyes
floor|37
energy gun|37
au ra|37
unworn bra|37|bra off|bra removed
twitter logo|37
spitroast|37
kiseru|37
two-footed footjob|37
pussy juice stain|37
lamia|37|naga|naga-ette|snake girl
tusks|37|tusk
button badge|37|button badges|can badge|pin-back button|pinback button|pin button
cuts|37|cut
sleeveless sweater|37
bandaged head|37
shouji|37|japanese sliding door|screen door
orange hairband|37
high-waist pants|37
2024|37
bite mark|37|bitemark
character profile|37
pancake|37|pancakes
briefcase|37
chest belt|37
green leotard|37
employee uniform|37
afloat|37|floating in water
parted hair|37|center part
burn scar|37
bra peek|37
black scrunchie|37
skates|37
drill sidelocks|37|drill locks
mixed-language text|37
bar (place)|37|bar|pub
fashion|37
ryouou school uniform|37
lineup|37|line-up|line up
people|37|background people
microdress|37
collage|37
two-tone bikini|37
hand in another's hair|37
holding controller|37
baozi|37|manjuu|meat bun|meatbun|nikuman|pork bun|porkbun|steamed bun
cream|37
multiple crossover|37
frilled kimono|37|frilled yukata
aran sweater|37|aran jumper
swim trunks|37|swimming trunks|swimtrunks
green thighhighs|37
cross scar|37|x scar
maid bikini|37
green sleeves|37
guro|37|gore
female pov|37
print bow|37
checkered scarf|37
train|37
tucking hair|37|hair tucking
contrail|37|condensation trail|contrails|vapor trail|vapor trails
gold chain|37
soda can|37|pop can
two-tone swimsuit|37
red socks|37|red kneehighs
animal penis|37
two-sided jacket|37
;q|37
lifebuoy|37|life preserver (ring)|lifesaver
orange gloves|37
holding doll|37
finger on trigger|37
eyepatch bikini|37
white scrunchie|37
banner|37|vertical flag
super saiyan|37
goggles around neck|37
cupcake|37|cupcakes
calligraphy brush|37|ink brush|writing brush
purple shorts|37
brown sweater vest|37
stylus|37|tablet pen
blue cardigan|37
green hairband|37
black cardigan|37
hair tie in mouth|37|scrunchie in mouth
bird girl|37
spider web print|37|web print
aqua dress|37
scowl|37
thigh belt|37
pompadour|37
black sash|37
frying pan|37|cooking pan|skillet
lily pad|37|lilypad|lilypads|water lily|water lily pad
song name|37|song title
trash can|37|dustbin|garbage can|trashcan|wastebasket
magazine (weapon)|37|ammunition magazine|gun magazine|magazine (gun)|stanag magazine
latin cross|37|christian cross
jirai kei|37
two-tone bow|37
black leggings|37
on bench|37
grey fur|37
bangs pinned back|37
sode|37
wa maid|37|japanese maid
string of fate|37|red string|red string of fate|red thread
mitsudomoe (shape)|37
obiage|37
yoga pants|37
striped pants|37
clothes in mouth|37
heart tattoo|37
sheep girl|37
colored extremities|37|darker arms|darker hands
squirrel ears|37
holding underwear|37
purple bodysuit|37
needle|37|needles
sparkle background|37
you gonna get raped|37|rape eyes|/yggr
fur-trimmed hood|37
plunging neckline|37
black feathers|37
megaphone|37|bull horn|bullhorn
bag charm|37
finger to cheek|37
holding basket|37
hand over own mouth|37
arm around neck|37
smokestack|37
wiffle gag|37
toy|37|toys
narrowed eyes|37
pokephilia|37
penis grab|37
purple coat|37
diffraction spikes|37
horned headwear|37
uchiwa|37
city lights|37
nipple rings|37|nipple ring
single kneehigh|37|one kneehigh
eastern dragon|37|chinese dragon
aqua skirt|37
deformed|37
holding smoking pipe|37|holding kiseru|holding pipe
left-handed|37|left handed
striped tail|37
chips (food)|37|chips|crisps
clitoral hood|37
embers|37|ember
perky breasts|37
color guide|37|color palette|palette (guide)
hagoromo|37
throwing|36|throw
digital media player|36|mp3 player
adjusting swimsuit|36
mechanical legs|36|robotic legs|robot legs
pink apron|36
flower pot|36|flowerpot|plant pot|pot (plant)
spoken anger vein|36
aiming at viewer|36|pov aiming
foot up|36
numbered|36
chef hat|36
laurel crown|36
exercising|36|exercise|working out
flute|36
costume|36
wet swimsuit|36
holding hammer|36
prone bone|36
multi-strapped bikini bottom|36
puckered lips|36
red pantyhose|36
diagonal-striped bow|36
mecha focus|36
hair horns|36
pantylines|36
blue hakama|36
covered face|36|face covered
horned helmet|36
hand on another's hip|36
piano|36|acoustic piano|analog piano|electric piano|manual piano
spade (shape)|36|spades (card suit)
evolutionary line|36
glitch|36
1koma|36|1panel
single pauldron|36|single spaulder
o-ring bottom|36|o ring bottom
anime coloring|36|cel shading (2d)
cum on stomach|36
corruption|36
mascara|36
cheese|36
facing to the side|36
bird on head|36
kanzashi|36
suspender shorts|36
neon trim|36
stage lights|36
hiding|36
short bangs|36
owl|36
santa dress|36
ejaculating while penetrated|36|cum while penetrated|ejaculation when penetrated
bubble tea|36|boba tea
long hair between eyes|36
gold bracelet|36
uranohoshi school uniform|36
looking at phone|36
stained glass|36
hallway|36|corridor|school hall
stomach cutout|36|midriff cutout
writing|36
object namesake|36
squirrel tail|36
gekkoukan high school uniform|36
reflective water|36
sake bottle|36
rudder footwear|36
kindergarten uniform|36
single hair ring|36
tongue piercing|36
lotus|36
bass guitar|36|bass
slave|36
shovel|36
layered bikini|36
e.g.o (project moon)|36
figure|36|figurine
strapless shirt|36
blue-framed eyewear|36|blue-framed glasses
holding cat|36
on shoulder|36
shibari over clothes|36
remote control vibrator|36
police hat|36
white cardigan|36
scar on forehead|36|forehead scar
horseshoe ornament|36
bat hair ornament|36
open dress|36
skirt suit|36|skirtsuit
food on head|36
basketball (object)|36
grinding|36
driving|36
french fries|36
snot|36
purple scarf|36
lace panties|36
twirling hair|36|hair twirl|hair twirling
holding paintbrush|36
black apron|36
looking over eyewear|36|looking over glasses|looking over sunglasses
strappy heels|36
riding crop|36
instant loss|36|instant loss 2koma
torn sleeves|36|ripped sleeves
hand on another's waist|36
shark hair ornament|36
in box|36|boy in a box|girl in a box
notched ear|36|broken ear|chipped ear|torn ear
pink pants|36
speaker|36|loudspeaker|speakers
lipstick mark|36
sleepwear|36|nightwear|sleep wear
flats|36
stuffed cat|36
strap between breasts|36|paisura|strap cleavage
newspaper|36
tracen training uniform|36
pink hoodie|36
electric fan|36|fan (electric)
puppet|36|puppets
asymmetrical horns|36
evening gown|36|evening dress
red cloak|36
slime girl|36|goo girl|googirl|slimegirl
gas mask|36|gas-mask
ear tag|36
yellow skin|36
profanity|36|swearing
dusk|36
qingdai guanmao|36|qing guanmao
white sports bra|36
shoulder spikes|36|spiked shoulders
pink sleeves|36
spill|36|spilled
black undershirt|36
plastic bag|36
bodysuit under clothes|36
u u|36
grenade|36|grenades
nightcap|36|sleeping cap|sleeping hat
purple halo|36
matching outfits|36|matching outfit
multicolored swimsuit|36
head grab|36
rabbit hood|36|bunny hood|rabbit-ear hood
laevatein (touhou)|36|laevatein
puffy detached sleeves|36
energy wings|36
red-tinted eyewear|36
soldier|36|infantry|soldiers
medal|36|medals
wide spread legs|36
grey horns|36|grey horn
head-mounted display|36|head mounted display|vr goggles|vr headset|vr visor
tiger boy|36
binoculars|36
magazine cover|36
sphere earrings|36
ramen|36
orange shorts|36
pill|36|pills
harem outfit|36|harem clothes
shikishi|36
treble clef|36
fluffy|36
x-shaped pupils|36
cosmetics|36
holding sheath|36
four-leaf clover|36|four leaf clover
green bra|36
pink scrunchie|36
hand grab|36|holding hand
paw shoes|36|paw boots
:i|36
come hither|36
goldfish|36
american flag legwear|36
public nudity|36
dice|36
earbuds|36
frogtie|36
crescent earrings|36|crescent earring
nipple bar|36
capri pants|36|capris|cropped pants
deer ears|36|reindeer ears
mismatched footwear|36
yellow-framed eyewear|36|gold-framed eyewear|yellow-framed glasses
pudding|36|flan
kodomo doushi|36|child on child
monkey tail|36
leg lock|36|legs around waist|legs lock
center-flap bangs|36
chainsaw|36
torn bodysuit|36|ripped bodysuit
alternate form|36|alternative form
o-ring thigh strap|36
twitching|36
white nails|36|white fingernails
large hat|36|big hat
cropped shoulders|36
holding arrow|36
chinese knot|36
torn cape|36|tattered cape
arm held back|36
covered abs|36
mochi|36
lifting another's clothes|36|lifted by another
high side ponytail|36
rabbit print|36|bunny print
flask|36
unworn helmet|36|helmet off|helmet removed
peeing self|36|peeing panties|peeing pants
broken glass|36
submerged|36
stethoscope|36
blue apron|36
sticker|36|stickers
small penis|36|little penis
watson cross|36
ancient egyptian clothes|36|egyptian clothes
happy valentine|36|happy valentine's day
pink bag|36|pink backpack|pink handbag
red umbrella|36
skin fangs|36
mohawk|36|mohican (hairstyle)
holding sign|36
birthday cake|36
grey bow|36
blue lips|36|blue lipstick|light blue lipstick
bullpup|36|bullpup rifle
orange-tinted eyewear|36
thick arms|36
paint|36
brown ribbon|36
dirty face|36|dirt on face
aerial fireworks|36
gold necklace|36
purple sweater|36
bloom|36
rubber boots|36|galoshes|rain boots|wellingtons
undersized clothes|36|too small|undersized clothing
finger in another's mouth|36
nontraditional playboy bunny|36
white suit|36
on table|36
what|36|wtf
pinching|36|pinch
red hoodie|36
after kiss|36
tally|36|tallies|tally marks
in tree|36
loose belt|36
hair flowing over|36
omelet|36|omelette
ice cube|36|ice cubes
seashell|36|seashells
duel|36
raincoat|36
candy cane|36
head on pillow|36
flower (symbol)|36
hugging doll|36|doll hug|plush hug
reverse upright straddle|36
smell|36|body odor|stink
japari symbol|36
disposable coffee cup|36|coffee cup
strangling|36|choking another|strangle
heart in mouth|36
lotion|36
cigar|36
red bag|36|red backpack
clitoral stimulation|36|clitoris stimulation
screaming|36|scream
brown capelet|36
on lap|36
petting|36
white-framed eyewear|36|white-framed glasses
chained|36
locker room|36
path|36
5koma|36
excalibur (fate/stay night)|36|excalibur
winged hat|36
lace-trimmed dress|36
frilled socks|36
praying|36|pray
mega pokemon|36
horn bow|36
holding condom|36
plum blossoms|36|plum blossom
fur scarf|36
frilled ribbon|36
animal ear headwear|36
red armor|36
plaid bowtie|36
blue sash|36
romper|36
holding handheld game console|36
cone horns|36
spanked|36|red butt
nijigasaki school uniform|36|nijigasaki academy school uniform|nijigasaki academy uniform
drumsticks|36|drumstick
covering own eyes|36|covering eyes|hands over eyes
shell casing|36|bullet casings|shell casings
blue pupils|36
orange kimono|36|orange yukata
hooded cape|36
ceiling light|36
aqua ribbon|36
black hakama|36
squirrel girl|36
holding clipboard|36
thigh pouch|36
bandaid on arm|36|bandaid on elbow
asticassia school uniform|36
paradis military uniform|36
sink|36
ladder|36
belly chain|36|waist chain
holding baseball bat|36|holding bat (baseball)
cooperative fellatio|36|multiple fellatio
yellow scrunchie|36
holding syringe|36
scratches|36|scratch
> o|36|o <
crotch rope|36|crotchrope
clover hair ornament|36
jealous|36|jealousy
pendant choker|36
heart-shaped pillow|36|heart pillow
abstract|36
hands on own head|36
clothed animal|36
shark|36
patterned clothing|36
american flag dress|36
darkness|36
print bowtie|36
toothbrush|36
carpet|36
orc|36|ork
feather earrings|36|feather earring
orange theme|36
nanamori school uniform|36
light trail|36
computer mouse|36|mouse (computer)
ribbed dress|36
cracked skin|36
jellyfish|36
orange bodysuit|36
over-rim eyewear|36|over-rim glasses|over rim glasses
club (weapon)|36|club
string of flags|36
rubbing eyes|36|eye rub|rubbing eye|wiping eyes
chain leash|36|collar with chain
2020|36
very long sleeves|36
arch|36
feather trim|36
patterned background|36
giving|36
white bag|36|white backpack
brown sailor collar|36
wedding|36|marriage
condom on penis|36
brown theme|36
ankle ribbon|36
gold bikini|36
green hoodie|36
unworn shirt|36|shirt off|shirt removed
panty straps|36
shower head|36
white tail|36
hill|36|hills
head back|36
naked sweater|36
fur coat|36
attack|36
breastless clothes|36|breastless clothing
hip bones|36|pelvic bone|pelvic bones
bamboo forest|36
back tattoo|36
restaurant|36
graffiti|36
cellphone photo|36|cellphone picture
aqua neckerchief|36
bow bikini|36
plantar flexion|36|toe-point|toe-point down
shoe dangle|36|flats dangling|heels dangling
turtleneck dress|36
shirt tug|36
mismatched bikini|36
sitting on face|36|face sitting|facesitting|sit on face
mechabare|36|mechanical organs|mechanical parts
fetal position|36
purple umbrella|36
sunburst|36
stray pubic hair|36
overskirt|36
purple sky|36
star halo|36
porkpie hat|36
vibrator under clothes|36
skull and crossbones|36
wife and wife|36
pink bodysuit|36
candlestand|36|candlestick
sailor bikini|36
princess|36
snowflake print|36
yellow vest|36
borrowed clothes|36|borrowed garments
jackal ears|36
trefoil|36
ok sign|36|ok
purple gemstone|36|amethyst (gemstone)
tokusatsu|36|sentai
character hair ornament|36
flame-tipped tail|36|fire-tipped tail|flame tipped tail|flaming tip tail|tail-tip fire
white theme|36
bento|36|bento-box|bento box|bentou|obento|obentou
ghost tail|36
mating press|36
rei no himo|36
hand on own leg|36
moss|36
orange neckerchief|36
licking finger|36|finger licking|licking fingers
car interior|36|inside car
rod of remorse|36
drawing (object)|36|picture (object)
thigh sex|36|intercrural|intercrural sex|straddle penis|sumata|thigh job|thighjob
bread slice|36|slice of bread
cat hat|36|cathat
broken horn|36
onee-loli|36
neck ruff|36
talisman|36
desert|36
large tail|36|big tail
white serafuku|36
american flag bikini|36
yunomi|36|japanese teacup
beach towel|36
striped bra|36
thumb ring|36
gae bolg (fate)|36|gae bolg
hand on another's ass|36
confused|36
daisy|36|aster (flower)|daisies|daisy (flower)
cold|36
hands in opposite sleeves|36|hands in sleeves
peeking|36|peek|peeping|spying
tombstone|36|grave stone|gravestone|headstone
holding popsicle|36
quill|36|feather pen
pink-framed eyewear|36|pink-framed glasses
denim skirt|36|jean skirt
moonlight|36
shaved ice|36|kakigoori|kakigori|shavedice|snow cone
shimakaze (kancolle) (cosplay)|36
character print|36
full beard|36
turtle shell|36
chest strap|36
panda|36
open shorts|36
snowflake hair ornament|36
holding lantern|36
faux traditional media|36|/ftrad
worried|36|concerned
duffel bag|36|gym bag
oversized shirt|36
arabian clothes|36
grey-framed eyewear|36|silver-framed eyewear
twitching penis|36|trembling penis
bulletproof vest|36|kevlar vest|plate carrier
plaid necktie|36
pirate|36|pirates
melting|36
yellow horns|36
bad feet|36
suspension|36|suspended
clothes hanger|36|coat hanger
white sash|36
black rose|36|black rose (flower)
grimace|36
single off shoulder|36
grey neckerchief|36
robot girl|36
holding sack|36
obliques|36
torn shorts|36|ripped shorts
dessert|36
nose piercing|36
mechanical tail|36
dreadlocks|36|hair loc|hair locs|hairlocs
bandaged neck|35
tailcoat|35
wide ponytail|35
see-through skirt|35|transparent skirt
holding panties|35
aqua bikini|35
fanny pack|35
green neckerchief|35
sigh|35|sighing
crossed bandaids|35|x bandaids
grey kimono|35
uneven gloves|35|asymmetrical gloves
tall female|35
kabedon|35|wall slam
heart o-ring|35|heart ring
impossible bodysuit|35
lemon slice|35
brown cape|35
smelling|35|sniffing
blur censor|35
greco-roman clothes|35
soccer ball|35|football (object)
sunrise|35
blue bag|35|blue backpack
striped sleeves|35
two-handed|35|two handed
light bulb|35|lightbulb
cum on legs|35|cum on leg|cum on thighs
shared clothes|35
g-string|35|g string
impregnation|35|impregnate
furry with furry|35
paddle|35
skirt tug|35
meiji schoolgirl uniform|35
frilled capelet|35
slime (creature)|35
cliff|35
swirl lollipop|35
enpera|35|hair in scarf
latex bodysuit|35
roman numeral|35|roman number|roman numbers|roman numerals
sweets|35
no feet|35
bound ankles|35
sideburns stubble|35
safety pin|35
purple sailor collar|35
spatula|35
naked jacket|35|naked gakuran|naked track jacket
finger to own chin|35|finger to chin
kuromorimine military uniform|35
pig|35|piglet|pigs
turnaround|35
fewer digits|35|3finger hand
shrimp|35|prawn
buzz cut|35
breast slip|35|boob slip
corpse|35
emoji|35
mechanical horns|35
horseback riding|35
instrument case|35
bandaid on pussy|35
shako cap|35
arched bangs|35
heart hands duo|35
false smile|35|fake smile
bare hips|35
flaming eye|35|burning eye|fiery eye
cocktail glass|35|martini glass
flustered|35
real life insert|35
after ejaculation|35
holding game controller|35
keyhole|35
legwear garter|35|sock garters|thighhigh garter
no eyewear|35|no glasses
white romper|35
shoulder carry|35|shoulder ride
brown kimono|35|brown yukata
green choker|35
orange fur|35
typo|35
uneven sleeves|35|asymmetrical sleeves
holding pencil|35
caught|35
fellatio gesture|35|blowjob gesture
cat print|35
turtleneck shirt|35
reflective floor|35
world war ii|35|/wwii|wwii
playing with own hair|35
alternate legwear|35
urethra|35
futa with male|35|futa on male|male on futa
holding swim ring|35|holding innertube|holding lifebuoy
disembodied head|35|detached head
cum on male|35|cum on boy
purple belt|35
ribbon-trimmed skirt|35
ribbon-trimmed thighhighs|35
mallet|35
user interface|35
dove|35|doves|white dove
rug|35
backless leotard|35
hadanugi dousa|35
burning|35|on fire
padlock|35
starry sky print|35
flat ass|35|no ass
grey border|35|gray border
transparent umbrella|35
yellow hoodie|35
cyberpunk|35
wire|35|wires
oversized animal|35|giant animal
o3o|35|.3.
kurokote|35
milk bottle|35
gem uniform (houseki no kuni)|35
baseball uniform|35
walk-in|35|walk in
monsterification|35
calendar (object)|35
skewer|35
bandage on face|35
strawberry shortcake|35
studded belt|35|stud belt|studbelt
dirty clothes|35
eyebrow cut|35|scar through eyebrow
grey necktie|35
nape|35|kubisuji
rice bowl|35|ricebowl|rice bowls
cum on penis|35
creator connection|35|artist connection
hands on another's head|35
anal fingering|35|fingering ass|fingering asshole
orange hat|35
magazine (object)|35|magazine|magazines
black pubic hair|35
multicolored fur|35
flexing|35|flex
smiley face|35
plectrum|35|guitar pick
red fur|35
counter|35|countertop
gown|35
asphyxiation|35|suffocation
pink eyeshadow|35
mop|35
town|35
champagne flute|35
pastry|35
egg (food)|35
phimosis|35
stripper pole|35
tuxedo|35
tokkuri|35|sake pottery bottle
teardrop facial mark|35
nose bubble|35|snot bubble
pulling another's clothes|35|pulled by another
pant suit|35|pants suit|pantsuit
carrying over shoulder|35
dress flower|35
patch|35|patches
blue horns|35
inflatable toy|35
quarter note|35|crotchet
zero suit|35
church|35
spread fingers|35
red sky|35
sleeping upright|35
no lineart|35|lineless|no line-art
single fingerless glove|35
cervix|35
tribadism|35|scissoring
hands on lap|35|hands in lap
pillow grab|35
star choker|35
instagram username|35
cuddling|35|cuddle|snuggle
veiny arms|35
whipped cream|35
upturned eyes|35
brown necktie|35
volleyball|35
naoetsu high school uniform|35
balcony|35
hand on another's neck|35
holding stick|35
zombie pose|35|jiangshi pose
striped horns|35
white male underwear|35|white underwear (male)
liquid|35
creature and personification|35
spilling|35
fish hair ornament|35
fleeing|35|escape|escaping|run away|running away
sun symbol|35|sun (symbol)
hooves|35|hoof
tree shade|35
bomber jacket|35|flight jacket
shading eyes|35
hand on hilt|35
horizontal-striped thighhighs|35
year of the rabbit|35
high contrast|35
drone|35
eraser|35
fried egg|35|sunny side up egg
pink fur|35
magatama necklace|35
ankle cuffs|35
red bandana|35
2019|35
snake tail|35
green lips|35|green lipstick
pink belt|35
sleep molestation|35|somnophilia
fanbox username|35
unusually open eyes|35
cat ear panties|35
cube|35|cubes
diadem|35
helm|35
tulip|35|tulips
boxers|35|boxer shorts
goatee stubble|35
kitauji high school uniform|35
hamster|35
year of the tiger|35
sleeping on person|35|sleeping on another
surfboard|35
hexagram|35
grey sleeves|35
butterfly print|35
insignia|35|military insignia
puffy shorts|35
gorget|35
see-through leotard|35|sheer leotard
afro|35
black garter straps|35
looking at mirror|35
samurai|35
humiliation|35
korean clothes|35
sword on back|35
cover image|35
blue eyeshadow|35
wrestling outfit|35
spoken character|35|spoken person
turban|35
floral print kimono|35
steam censor|35|censor steam|convenient bath steam
bisexual female|35|bisexual (female)
russian text|35|russian
see-through legwear|35|sheer legwear
santa bikini|35
;3|35
basketball|35
potato chips|35|potato chip
fishnet top|35|fishnet shirt
red trim|35
orange scrunchie|35
fine art parody|35
clothed female nude female|35|/cfnf|cfnf|clothed female naked female|nude female clothed female
pith helmet|35
steering wheel|35
milk carton|35
caterpillar tracks|35
vending machine|35
pink socks|35|pink kneehighs
different reflection|35
dust|35
negligee|35
hand in panties|35|finger in panties
lace bra|35
harem|35
vertical-striped skirt|35
collared cape|35
look-alike|35|appearance connection|look alike|lookalike
heart balloon|35|heart-shaped balloon
bit gag|35|bitgag
multicolored bodysuit|35
carrot necklace|35
footprints|35|footprint
space helmet|35|astronaut helmet
roller skates|35
toast|35
chemise|35
party hat|35|birthday hat|party hats
utaite|35|utaite (singer)
seamed legwear|35
glowing sword|35
curry|35
bear hair ornament|35
baseball|35
leotard pull|35
bird legs|35
alley|35
fake phone screenshot|35|lock screen|phone screen
red one-piece swimsuit|35|red swimsuit
cave|35|caves
wreath|35
juice box|35|juicebox
yugake|35
incoming attack|35|attacking viewer
short sword|35
thigh ribbon|35|thigh lace-up
greatsword|35
ainu clothes|35
bat ears|35
cheating (relationship)|35|cheating
ofuda on clothes|35
sticker on face|35|cheek ornament|cheek sticker|sticker on cheek
multicolored horns|35
behind another|35
lip piercing|35
crazy smile|35
yellow belt|35
brown hairband|35
industrial pipe|35|pipe (industrial)|pipe (plumbing)|pipes|water pipe
cousins|35
long tail|35
coral|35|corals
clothes down|35|clothing down
goat ears|35
cameo|35
blowing kiss|35|air kiss|blown kiss|flying kiss|thrown kiss
open-chest sweater|35|keyhole sweater
hikimayu|35
fiery hair|35|fire hair|flaming hair
tied up (nonsexual)|35|tied|tied up
veiny breasts|35
cafe|35|coffee shop
pink vest|35
roots (hair)|35
bird on hand|35|bird in hand|bird on finger
pool ladder|35
boxing gloves|35|boxing glove
oni mask|35
deviantart username|35
fourth wall|35|4th wall
plaid bikini|35|plaid bikini bottom|plaid bikini top
toon (style)|35|cartoon|toon
headlamp|35
hyur|35
scar on neck|35|neck scar
keyboard (instrument)|35|electric keyboard
sangvis ferri|35
drawer|35|drawers
wrinkled skin|35|wrinkles
have to pee|35|need to pee
team rocket|35
school hat|35|kindergarten hat
adjusting gloves|35
winged helmet|35|wing helmet
cumulonimbus cloud|35
orange scarf|35
crotchless panties|35
torch|35
stitched face|35
cooking pot|35|pot (cooking)
traditional nun|35
licking nipple|35|licking nipples|nipple lick|nipple licking
hickey|35
mole under each eye|35
blood from eyes|35|blood tears|bloody tears|crying blood
gold choker|35
lace-trimmed sleeves|35
censored nipples|35|nipple censor
power symbol|35
ribbed legwear|35
sparks|35|spark
fake wings|35|faux wings
rocket launcher|35|missile launcher|recoilless rifle
ufo|35
whale|35
nail (hardware)|35|nail
2018|35
eyebrow piercing|35
millennium cheerleader outfit (blue archive)|35
wooden table|35
blood stain|35|blood stains|bloodstains
skull print|35
patchwork skin|35
caustics|35|caustic lighting
hands on own thighs|35
multicolored shirt|35|multicolored blouse
trick or treat|35
thick eyelashes|35
pink pajamas|35
text-only page|35|text only page
untied panties|35
covering nipples|35
drawing tablet|35
pink coat|35
vial|35|vials
alternate skin color|35
sleeve garter|35
falling feathers|35
spinning|35|spin|twirling
ancient greek clothes|35|greek clothes
black male underwear|35|black underwear (male)
cheek pinching|35|cheek pinch|pinching cheek|pinching cheeks
grey scarf|35
orange choker|35
hand on another's stomach|35
single gauntlet|35
holstered|35|holstered weapon
two-tone bodysuit|35
yellow bag|35|yellow backpack
poke ball print|35
manga (object)|35|doujin (object)|doujinshi (object)
shoulder boards|35
shuriken|35|ninja star|throwing stars
pearl (gemstone)|35
leaning on object|35
untucked shirt|35
whisk|35|eggbeater
product placement|35|brand name
barcode tattoo|35
holding another's hair|35
briefs|35
constellation print|35
pulling|35
naked coat|35|naked fur coat|naked jacket|nude coat
teasing|35|tease
jingasa|35
mustache stubble|35
rubble|35
sports car|35|supercar
under table|35|under desk|under the table
sideways|35
sketchbook|35|sketchpad
crepe|35
sword of hisou|35
white headdress|35
cloud print|35
multicolored gloves|35
stuck|35
spread wings|35
cropped vest|35
tam o' shanter|35
satchel|35
cheek poking|35|cheek poke|poking cheek|poking cheeks
tape gag|35|tapegag|tape gagged
bowl cut|35
happy tears|35
head on another's shoulder|35|head on shoulder
white armor|35
cherry blossom print|35
neckwear grab|35
hitachi magic wand|35|wand vibrator
grey belt|35|gray belt
finger in own mouth|35|finger in mouth|finger inside mouth|fingers in mouth|fingers inside mouth
dreaming|35|dream
ouji fashion|35|kodona|ouji (fashion)
spandex|35
bad hands|35
white bird|35
loose clothes|35
cyclops|35
holding whip|35
turtle|35
thrusters|35
blue collar|35
barrel|35
blue armor|35
refrigerator|35|fridge
pink blood|35
buck teeth|35
comb|35|hair comb
purple eyeshadow|35
ace (playing card)|35|ace
palm leaf|35
shark hood|35
lycoris uniform|35
yellow sash|35
star necklace|35
st. gloriana's school uniform|35
breasts on glass|35|breasts against glass
alarm clock|35
skull mask|35
shortstack|35|short stack
mouth veil|35
ovum|35
sparse pubic hair|35
standing on liquid|35|standing on water
window shadow|35|window shade
yellow choker|35
cropped hoodie|35
cabinet|35
skirt around one leg|35
crotch plate|35
convenient arm|35
pocky day|35|pepero day
squirrel|35
birdcage|35|bird cage
swing|35|swings
trumpet|35
curly eyebrows|35
feather-trimmed sleeves|35
single vertical stripe|35
leg belt|35
diving mask|35
festival|35
yellow thighhighs|35
tarot|35|tarot card|tarot cards
office|35
green apron|35
blue headband|35
holding cane|35|holding walking stick
prayer beads|35
eye focus|35|eyes focus
straddling paizuri|35
seigaiha|35
heart button|35|heart-shaped buttons
jersey|35|official jersey|sports jersey
blueberry|35|blueberries|blue berry
racket|35
tail bell|35|tailbell|tail bells|tailbells
pyrokinesis|34|fire magic|fire manipulation|pyromancy
year of the ox|34
traffic light|34|stoplight|traffic lights|traffic signal
vertical-striped pantyhose|34
halloween bucket|34|halloween basket|pumpkin basket|pumpkin bucket
beckoning|34|beckon
morning|34
faucet|34
pastel colors|34
impossible dress|34
impossible leotard|34
pencil dress|34
lace-trimmed thighhighs|34
claw (weapon)|34
shared scarf|34|scarf sharing
blue-tinted eyewear|34
pink-tinted eyewear|34
staff (music)|34|musical staff
alternate headwear|34|/ahw|alternate hat|alternative hat|alternative headwear
two-tone ribbon|34
champion's tunic (zelda)|34
taiyaki|34
sweatpants|34|sweat pants
flame print|34|fire print
sleeve bow|34
pond|34
sweatband|34|sweat band|sweat bands|sweatbands
knees apart feet together|34
chandelier|34
naked bandage|34|nude bandage
tacet mark (wuthering waves)|34
wooden bucket|34
striker unit|34|striker units
dynamax band|34
square 4koma|34
surrounded by penises|34
energy ball|34
walkie-talkie|34|walkie talkie
brown socks|34|brown kneehighs
open skirt|34
tricorne|34|tricorne hat
aroused|34
tight shirt|34
elbow carry|34
head between breasts|34|head in breasts
sweater around waist|34
puffy pants|34
purple capelet|34
swim briefs|34|speedo|swimming briefs
stiletto heels|34
butler|34
breast bondage|34
wind chime|34|windchime
purple horns|34
purple-tinted eyewear|34
guitar case|34
two-tone footwear|34
watering can|34|watering pail|watering pot
tripping|34|trip|tripped
red hood|34
fff threesome|34
fur-trimmed legwear|34
black sweater vest|34
against railing|34|leaning on rail
gold hairband|34
triangle earrings|34
screentones|34
black buruma|34
2016|34
sweet potato|34|yam|yams
holding helmet|34
title|34
tickling|34|tickle
incoming gift|34
video camera|34
spoken sweatdrop|34
tennis uniform|34
little busters! school uniform|34
beam rifle|34
buttoned cuffs|34
multiple condoms|34
tactical clothes|34|tactical clothing
shoulder strap|34
prostitution|34|prostitute
bandaid hair ornament|34
painterly|34
bondage outfit|34
window blinds|34|blinds
checkered necktie|34
hand on eyewear|34|hand on glasses
3others|34
gold armor|34
chicken (food)|34
spider|34
censored identity|34|eye censor|identity censor
long beard|34
mage staff|34
strapless bra|34
flower ornament|34
d-pad|34
when you see it|34
railroad tracks|34|railroad|railway tracks|train tracks
breast curtain|34|breast veil
orange pants|34
hands on headwear|34|hands on hat
tangzhuang|34
baguette|34|french bread
starter pokemon trio|34
curtain grab|34
poncho|34
plaid pants|34
holding scissors|34
hawaiian shirt|34|aloha shirt
bow choker|34
age progression|34
wooden wall|34
hair through headwear|34
holly|34
ooarai military uniform|34
stole|34
multiple braids|34
polka dot dress|34|polka-dot dress
shower (place)|34
body freckles|34
beach chair|34
fur-trimmed cloak|34
open pants|34
lipstick tube|34|red lipstick tube
brushing hair|34|combing|combing hair|hair brushing|hairbrushing
spiked armlet|34
scepter|34|sceptre
mechanical hands|34|robot hands
2017|34
hakama pants|34|hakama shorts
flower tattoo|34
side-tie leotard|34
calendar (medium)|34
nengajou|34
mars symbol|34|iron sign|iron symbol|male sign|male symbol|mars sign
purple sash|34|purple obi
chaps|34
shuuchiin academy school uniform|34|shuuchiin academy uniform
handsfree ejaculation|34|untouched ejaculation
pale color|34|pale colors
volleyball uniform|34
low-tied sidelocks|34|low tied sidelocks
arm wrap|34|arm wraps
pixiv id|34
puckered anus|34|puffy anus
thick mustache|34
striped sweater|34
fine fabric emphasis|34
sidepec|34
left-to-right manga|34|left-to-right|left to right manga
bow (music)|34|bow (instrument)|bow (musical)|violin bow
tanuki|34
selfcest|34
goblin|34
lion|34
face to breasts|34
fish (food)|34
holding balloon|34
ushanka|34
drinking straw in mouth|34|straw in mouth (drinking)
hair ears|34
kalashnikov rifle|34|kalashinkov rifle
long shirt|34|t-shirt dress
board game|34
holding pillow|34
omurice|34|rice omelet
fangs out|34
claw ring|34|finger armor ring
pearl earrings|34
column lineup|34
holding leaf|34
crotch rub|34
prehensile hair|34
health bar|34|hp bar|lifebar
star facial mark|34
slap mark|34|spank mark
thigh cutout|34
2015|34
holding ice cream|34
park bench|34
chasing|34|chase
animal bag|34|animal backpack
super robot|34
blue cloak|34
skull earrings|34|skull earring
bow earrings|34
overcast|34
bomb|34
purple fur|34
pink collar|34
excessive cum|34
yellow wings|34
dalachi (headdress)|34
hooded robe|34
wrestling|34
utility belt|34
poker chip|34|chip (poker)|poker chips
small sweatdrop|34
menu|34
rabbit boy|34
banknote|34|paper money
x|34
futanari masturbation|34|newhalf masturbation
reach-around|34|handjob from behind|reach around|reacharound
yellow pants|34
mummy costume|34
anti-materiel rifle|34|anti-material rifle|anti material rifle|anti materiel rifle|anti-tank rifle
bear girl|34
dwarf|34|dwarfs|dwarves
aegyo sal|34
eyewear strap|34|eyewear chain|glasses chain
tri tails|34|triple-tails
perineum|34|taint
yellow bra|34
holding brush|34
orange thighhighs|34
triangle hair ornament|34
neon lights|34
redesign|34
pink sailor collar|34
leather belt|34
pole dancing|34
tail wrap|34|hugging with tail
kappougi|34
69|34
if they mated|34|fanchild
frilled cuffs|34
plate armor|34
yellow coat|34
bandaid on hand|34|bandaid on finger
bangboo (zenless zone zero)|34
mismatched pubic hair|34
train station|34
6+others|34|6others
taut dress|34
fake antlers|34
strawberry print|34
naked sheet|34|nude sheet
between thighs|34
implied futanari|34
sanshoku dango|34|hanami dango|tricolor dango
symmetry|34|symmetrical
failure|34|fail
after paizuri|34
fertilization|34
furrification|34
orange slice|34
gradient skin|34
aqua jacket|34
electrokinesis|34|electricity manipulation
color connection|34
ink|34
blue robe|34
haneoka school uniform|34
polo shirt|34
skyline|34|city skyline
plaid jacket|34
marker|34
eyewear on headwear|34
baseball mitt|34|baseball glove
condom packet strip|34
brown tail|34
multicolored bow|34
sports bikini|34
veranda|34|engawa|verandah
holding water gun|34
spring (season)|34
doyagao|34|doya-gao
hairdressing|34|hair dressing
hair brush|34|hairbrush
flip phone|34
timestamp|34|time stamp
d-pad hair ornament|34
sleep mask|34|sleeping mask
air conditioner|34|a/c|aircon
fake facial hair|34
respirator|34
choko (cup)|34|sake cup
curled fingers|34
meandros|34
strap-on|34|strap on|strapon
strongman waist|34
warship|34
camellia|34|camellia (flower)
fishing|34
gate|34
single pantsleg|34|one pantsleg
neck fur|34
hikarizaka private high school uniform|34
viera|34
suppressor|34|silencer|sound suppressor
green flower|34
hand tattoo|34
wooden fence|34
projected inset|34
aqua theme|34
excessive pubic hair|34
mini-hakkero|34|mini hakkero
checkered kimono|34|checkered yukata
combat helmet|34|military helmet
shoelaces|34
sitting on stairs|34
blue brooch|34
through clothes|34
blue tongue|34
monkey|34
blood in hair|34|blood on hair|bloody hair
brown-framed eyewear|34|brown-framed glasses
full nelson|34
group picture|34|group shot
fish girl|34
bow legwear|34|bow socks|bow thighhighs|sock bow|thighhigh bow
pillbox hat|34
spider girl|34
groin tendon|34
pain|34|ouch
tube|34|tubes
pokemon on head|34
holding shoes|34|shoes on hands
holding gohei|34
loose bowtie|34
open bra|34|unfastened bra|unhooked bra|untied bra
magnifying glass|34|magnifying glasses
red cross|34
dinosaur|34
blank censor|34|full censor
mimikaki|34|ear cleaner|japanese ear pick
shared umbrella|34|sharing umbrella
striped shorts|34
screen|34
squid|34
bruise on face|34
beamed sixteenth notes|34|beamed semiquavers
unconscious|34
st. gloriana's military uniform|34
square-end necktie|34
breath weapon|34
twincest|34
drop-shaped pupils|34
plaid background|34|/plaidbg
blue sclera|34
choppy bangs|34
heel up|34|heel raised
uneven horns|34
destruction|34
frilled shorts|34
pet play|34|petboy
male playboy bunny|34|bunny suit (male)|bunnysuit (male)|playboy bunny (male)
countdown|34
inverted cross|34|antichrist cross|cross of saint peter|upside-down cross
crest|34
fur-trimmed skirt|34
overgrown|34
chainmail|34|mail armor
multicolored coat|34
dominatrix|34
brown cloak|34
wheel|34|wheels
school emblem|34
head bump|34|bump|headbump
penis out|34|penis outside
notepad|34
rabbit ear hairband|34
pussy juice puddle|34
variations|34
spanking|34
artificial vagina|34|fleshlight|onahole|pocket pussy
pie|34
biker clothes|34
stationary restraints|34
multiple piercings|34
gatling gun|34|gatling
rainbow order|34
lettuce|34
surprise kiss|34
birthmark|34
platform heels|34
clover print|34
two-tone bowtie|34
purple hoodie|34
setsubun|34
tissue|34|tissues
disgust|34|disgusted
column|34|columns
visible air|34
arm blade|34
m4 carbine|34|m4a1|m4 sopmod ii|mk 18 carbine
digitigrade|34
neck|34
broken halo|34
butterfly on hand|34|butterfly on finger
pacifier|34|binky
used tissue|34|tissue wad|tissue wads
desk lamp|34
scar on stomach|34
sitting in tree|34|sitting on tree|tree sitting
pointing at another|34
inset|34
sleeveless turtleneck leotard|34
yellow armband|34
sideless kimono|34
berry|34|berries
nail art|34
wisteria|34
truck|34|lorry
ritual baton|34
german clothes|34
pectoral grab|34
striped headwear|34|striped hat
against tree|34
union jack|34|british flag|uk flag|united kingdom flag
no sclera|34
drying|34|toweling off
budget sarashi|34
photo inset|34
purple tail|34
crosswalk|34|pedestrian crossing|zebra crossing
ammunition pouch|34|ammo pouch|magazine pouch
chocolate bar|34
hands on another's cheeks|34
pink wings|34
very long fingernails|34
low neckline|34
plant girl|34|plantgirl
pixiv username|34
thick beard|34
opening door|34
holding guitar|34
stuffed shark|34
index fingers together|34
dyed bangs|34
spine|34
dixie cup hat|34
white mask|34
cutout above navel|34
dolphin|34|dolphins
palms|34
battle axe|34|war axe
large testicles|34
naginata|34
futa with futa|34|futa on futa
prosthetic leg|34|artificial leg
gradient dress|34
shallow water|34
cum on feet|34
old woman|34
you're doing it wrong|34
anzio school uniform|34
impaled|34
black bridal gauntlets|34
poke ball symbol|34
bowl hat|34
pointy nose|34
forked tongue|34|snake tongue|split tongue
striped kimono|34|striped yukata
cupless bra|34|breastless bra|nippleless bra
pointer|34
. .|34
lizard tail|34|salamander tail
treasure chest|34
triforce|34
cross print|34
animal hug|34|hugging animal
inflation|34
bird on shoulder|34
crystal wings|34
leg hold|34
cheering|34|cheer|cheered
multiple scars|34
side up bun|34
mace|34
whispering|34|whisper
green bodysuit|34
tennis racket|34
x x|34
incoming food|34|feeding viewer
doughnut hair bun|34|donut hair bun
homurabara academy school uniform|34|homurahara academy school uniform|homurahara academy uniform
pink pantyhose|34
missile|34
rotational symmetry|34
round image|34|circular image|tondo
caution tape|34|police tape|warning tape
crossbow|34
hammer and sickle|34
mole on ass|34
jack-o' challenge|34
stab|34|stabbed|stabbing
wolf cut|34
gusset|34
cum on hands|34|cum in hands
open robe|34
open window|34
stone floor|34
power symbol-shaped pupils|34
presenting foot|34
sparkler|34|sparklers
green-framed eyewear|34|green-framed glasses
fur-trimmed kimono|34
rectangular mouth|34|:[]|square mouth
handkerchief|34
colored shoe soles|34
belt bra|34|beltbra
brown wings|34
hand puppet|34|handpuppet|hand puppets
tankini|34
object through head|34
autobot|34
white eyelashes|34
circle cut|34
white hood|34
3d background|34
palette (object)|34|palette
nike (company)|34|nike
talking on phone|34|on phone
breasts on head|34|headboob
hooded sweater|34
white halo|34
bodice|34
circle name|34
pavement|34
tanabata|34
intravenous drip|34|iv|iv drip
spirit|34
fishnet gloves|34
kettle|34
crescent print|34
penis size difference|34
grabbing another's chin|34|chin grab|chin hold|chin lift
diamond cutout|34
wiping tears|34
grey sports bra|34
snap-fit buckle|34|quick release buckle|side release buckle
cross-laced dress|34
kissing forehead|34|forehead kiss|kiss on forehead
undone necktie|34|untied necktie
excited|34
real world location|34
in food|34|girl in food
purple neckerchief|34
harvin|34|harbin
mascot|34
chocolate on body|34
priest|34
leg armor|34
fallen down|34|fell down
breast focus|34
fighter jet|34|jet fighter
potion|34
blunt tresses|34
blue feathers|34
breathing fire|34|fire spit|spitting fire
pocky kiss|34|pocky game
magical musket|34
stone wall|34
deer antlers|34
latex gloves|34
soap|34
instagram logo|34
clothed masturbation|34
head down|34
spitting|34
naked cape|34|nude cape
imminent fellatio|34
industrial piercing|34
caressing testicles|34|ball caress|fondling testicles
solid eyes|33
ribbon bondage|33
brown bowtie|33
open belt|33|unbuckled belt|undone belt
chewing|33
viewer holding leash|33|pov leash
cockpit|33
mask around neck|33
carrying under arm|33
drill|33
youkai (youkai watch)|33
simplified chinese text|33|simplified chinese
yellow sleeves|33
mahjong|33|mahjongg
tablecloth|33
orange hoodie|33
grey ribbon|33
cropped sweater|33
buttjob|33|assjob|hotdogging|shirikoki
through wall|33|stuck in wall|wall stuck
palms together|33
black theme|33
checkerboard cookie|33
multiple weapons|33
glutton|33
white trim|33
lion boy|33
spiked choker|33
bad proportions|33
tooth necklace|33|fang necklace|teeth necklace
tiger stripes|33
nostrils|33|nostril
tree stump|33
stadium|33
dirndl|33
spiked tail|33
cotton candy|33|candy floss|fairy floss
ho-kago tea time|33|after-school tea time|hokago tea time|houkago tea time
sunburst background|33|macedonian flag
big nose|33
arm armor|33
sword over shoulder|33
stroking own chin|33|chin stroking|stroking chin
wheelchair|33
scissor blade (kill la kill)|33|scissor blade
chef|33|chef uniform
holding vegetable|33
scar on leg|33|leg scar
polka dot bra|33|polka-dot bra
kusazuri|33
love letter|33|loveletter
bowing|33
red mask|33
partially underwater shot|33
brown apron|33
bat girl|33
severed head|33
large hands|33
girthy penis|33|thick penis
green socks|33|green kneehighs
deer|33
pink border|33
striped gloves|33
no wings|33
circle skirt|33|circle dress|spread dress|spread skirt
undressing another|33
white garter straps|33
fake mustache|33|fake moustache|mustached girl
red apron|33
turtleneck leotard|33
blue border|33
black garter belt|33
unworn bikini top|33|bikini top removed
green capelet|33
heart facial mark|33
rainbow gradient|33
unworn boots|33|boots removed
gym|33|gymnasium
collared vest|33
year of the dragon|33
cloth gag|33|otm gag
torn jeans|33|ripped jeans
traditional youkai|33|youkai
goat girl|33
skateboard|33
traditional halo|33
body hair|33
coif|33
bolo tie|33
no jacket|33
mechanical pencil|33
hanging|33
ribbon-trimmed collar|33
ramune|33
battery indicator|33
two-tone headwear|33
in bucket|33|girl in bucket
chart|33
tail censor|33|censor tail|convenient tail
delinquent|33|yankee
sleeveless hoodie|33
japanese flag|33
garden|33
micro panties|33
cowboy western|33|western
heart tail|33|heart tails|tail heart
:x|33
red tank top|33
crescent facial mark|33
cow boy|33
juice|33
ketchup|33
print jacket|33
three-dimensional maneuver gear|33|3dmg
dress tug|33
single strap|33
hand on own shoulder|33
holding hose|33
psychic|33|esper
dust cloud|33
ankle strap|33
dark halo|33
painting (action)|33|painting
large insertion|33|extreme insertion|huge insertion
torpedo tubes|33
shiba inu|33
no halo|33
grey bikini|33|gray bikini|grey bikini bottom|grey bikini top
ginkgo leaf|33|gingko leaf
graveyard|33|cemetery
stove|33
lotion bottle|33
large wings|33
sunflower hair ornament|33
hair in own mouth|33|hair in mouth
anilingus|33|analingus|annilingus|rimjob
cat teaser|33|cat toy
green bag|33|green backpack|green handbag
overall shorts|33
off-shoulder bikini|33
fireflies|33
layered kimono|33|multilayer kimono
ribbon-trimmed clothes|33
two-tone leotard|33
brown corset|33
yellow bodysuit|33
boned meat|33|manga meat
kitchen knife|33
in the face|33
eye trail|33
expressive hair|33
cucumber|33|cucumbers
venus symbol|33|copper sign|copper symbol|female sign|female symbol|venus sign
c:|33
spoken object|33
on person|33|on another
floating cape|33|cape billowing|floating capelet|floating cloak
foliage|33
holding fishing rod|33
straitjacket|33|straight jacket|straightjacket
brown hoodie|33
spear the gungnir|33
orange skin|33
horns through headwear|33
wrist guards|33
ballerina|33
mechanical ears|33
brushing teeth|33
sitting on object|33
deerstalker|33
multiple drawing challenge|33
white umbrella|33
horse penis|33|horse cock|horsecock
yagasuri|33
diving suit|33
laser|33|laser beam|lasers
ankle lace-up|33|ankle lace up
multicolored footwear|33
purple fire|33|purple flame
ryona|33
mole on cheek|33
harem pants|33
eagle|33
pearl bracelet|33
grey bra|33|gray bra
halberd|33|pole axe|poleaxe|pollaxe
leopard ears|33
akeome|33
inset border|33
holding ladle|33
gauze|33
team rocket uniform|33
unamused|33
wooden sword|33
raised fist|33|air punch
lapel pin|33
molestation|33|molester|molesting
role reversal|33
ribbed sleeves|33
unworn bag|33|bag removed
pussy piercing|33
dark aura|33
happi|33
messy|33
blue armband|33
wiping face|33
yuigaoka school uniform|33
takoyaki|33|octopus balls
breast smother|33
cup ramen|33|cup noodles
flower brooch|33
forehead-to-forehead|33|forehead to forehead
rabbit-shaped pupils|33|bunny-shaped pupils
tegaki|33
picnic basket|33
sleeveless coat|33
park|33
weighing scale|33|weighing scales|weight scale
leather gloves|33
hand on own neck|33|hand on own throat
suspended congress|33|stand and carry
tempura|33
holding jacket|33
grey nails|33|grey fingernails
drawing bow|33
full-length zipper|33|full length zipper
key necklace|33
bendy straw|33
deer girl|33
oversized food|33|giant food
torn|33
grabbing another's arm|33
shards|33
jaguar ears|33
panda ears|33
blood on knife|33|blood-stained knife|bloody knife
yasogami school uniform|33
cheek press|33|cheek rub
holographic interface|33
hair lift|33
yellow socks|33|yellow kneehighs
projectile lactation|33
thick lips|33
yellow apron|33
holding stylus|33
log|33
yellow cape|33
linear hatching|33|line shading
cupping hands|33|cupped hands
asian|33
moon (ornament)|33
gamepad|33
invisible penis|33|invisicock
multiple bracelets|33
kibito high school uniform|33
shared food|33|mouth-to-mouth feeding|mouth to mouth feeding
lube|33
drum set|33|drum kit
phonograph|33|gramophone|record machine|record player|victrola
39|33
cleaning|33
vocaloid append|33
tail piercing|33
sheet music|33|musical sheet|musical sheets|music sheet|music sheets
fast food|33
tent|33
multiple swords|33
helicopter|33
kigurumi|33|masker
reindeer costume|33
hagoita|33
blue tail|33
concert|33
pointless condom|33
shoulder belt|33
orange sailor collar|33
hand on another's leg|33
fur-trimmed shorts|33
sidesaddle|33
unworn socks|33|socks off|socks removed
club (shape)|33|clubs (card suit)
bud|33
lounge chair|33|sun lounger
phallic symbol|33|phallic object
grey bodysuit|33|gray bodysuit
spiked club|33
blue tunic|33
streamers|33
yellow sweater vest|33
blonde pubic hair|33
flower necklace|33
yes-no pillow|33
unworn sandals|33|sandals removed
art program in frame|33
unworn gloves|33|glove removed|gloves removed
gun sling|33|sling|sling (firearms)
lace choker|33
centaur|33
back focus|33
licking another's face|33|face lick|face licking|licking face
oral invitation|33
star sticker|33
spread pussy under clothes|33
lily of the valley|33|suzuran
sunflower field|33
mahjong tile|33|mahjong tiles
confession|33
ghost costume|33
shorts under dress|33
rabbit house uniform|33
light areolae|33
guiding hand|33
ass ripple|33
pink tail|33
shin guards|33|leg guards
arm between breasts|33|hand between breasts
pink camisole|33
sidecut|33
yurigaoka girls academy school uniform|33
kuromorimine school uniform|33
christmas lights|33
yes|33
pink one-piece swimsuit|33|pink swimsuit
white lily|33
implied yuri|33
mismatched sleeves|33
art tools in frame|33
ribbon in mouth|33
looking at food|33
curtsey|33|curtsie|curtsy
scarlet devil mansion|33
green fur|33
hatsune miku (cosplay)|33
friends|33
master sword|33
lighter|33
pointy footwear|33|curled-toe shoes|curled toe shoes|pointy boots|pointy shoes
party popper|33|confetti popper
cactus|33
bath yukata|33
dialogue box|33
pine tree|33
sweaty armpits|33
purple socks|33|purple kneehighs
>o<|33
grey tail|33
magatama earrings|33|magatama earring
flashlight|33|electric torch
sweaty clothes|33
no eyebrows|33
head only|33
cat on head|33
hexagon|33
colored shadow|33
pov doorway|33
blank speech bubble|33|blank thought bubble|blank word balloon|blank word bubble|empty speech bubble|empty word bubble
cooperative paizuri|33|multiple paizuri
volleyball (object)|33
male maid|33
tiered tray|33
ferris wheel|33
holding tablet pc|33
globe|33
stone lantern|33
white butterfly|33
holding own tail|33
shinsengumi|33
u.a. school uniform|33
sex machine|33|dildo machine
video game|33|videogame|video games|videogames
shirt in mouth|33
bear print|33
voyeurism|33|voyeur
soup|33
tribal|33
pokemon on shoulder|33
sausage|33
spooning|33
necktie grab|33|necktie pull|tie grab|tiegrab
artificial eye|33
fortissimo|33
stepped on|33|stepping on person
broken chain|33|broken chains
gym storeroom|33|gym equipment shed|gym storage room
novel cover|33
high kick|33
transparent wings|33
star brooch|33
brown bikini|33
covered penis|33
orange pantyhose|33
wiping sweat|33
cocktail dress|33
dark penis|33|black cock
two-sided coat|33
holding needle|33
sakuramon|33
western dragon|33
holding saucer|33
origami|33
german text|33|german
naked kimono|33
colored inner animal ears|33
voice actor|33|seiyuu|voice actress
lace-trimmed skirt|33
huge bow|33
holding bucket|33
k-pop|33
dowsing rod|33|dowsing rods
group name|33|band name
cross tie|33|x-shaped choker
loungewear|33
shimaidon (sex)|33
print bra|33
pants rolled up|33|rolled pants legs|rolled-up pants
mixing bowl|33
yellow tail|33
full-body tattoo|33|full body tattoo
freediving|33
exhausted|33
cheek squash|33
cat day|33
sig sauer|33
blood on arm|33|bloody arm
off-shoulder jacket|33
pink petals|33
icing|33|frosting
visor (armor)|33
fingering through clothes|33
argyle pantyhose|33
green wings|33
holding violin|33
crate|33|crates
fireplace|33
doctor|33
fourth east high school uniform|33
hydrokinesis|33|water magic|water manipulation
embellished costume|33
candy hair ornament|33
ear wiggle|33|ear twitch
triangle print|33
gibson les paul|33|les paul
ass cutout|33|heart ass cutout
mechanization|33|robotification|robotization
pink wrist cuffs|33
thighhighs pull|33|thighhigh pull
shikigami|33|paper ghost
cheek bulge|33|bulging cheeks
brown sleeves|33
dumbbell|33
mesugaki|33|bitch brat
double fox shadow puppet|33|double fox hand sign
tail grab|33
food-themed earrings|33|food themed earrings
pikmin (creature)|33
pinstripe shirt|33
vibrator under panties|33
load bearing vest|33
short jumpsuit|33
ballet slippers|33|ballet shoes|pointe shoes
pink capelet|33
animal ear legwear|33|animal band legwear
spiked shell|33
pasta|33
konohagakure symbol|33
sunscreen|33|sunblock|suncream|suntan lotion
winged footwear|33|winged boots|winged shoes
werewolf|33
tropical fish|33
fur-trimmed footwear|33
bucket hat|33
earth (ornament)|33
angel and devil|33
spiked halo|33|compass rose halo
frilled leotard|33
teacher and student|33
sleeve ribbon|33
naked hoodie|33|nude hoodie
crime prevention buzzer|33|personal alarm
vertical-striped jacket|33
rough sex|33
soda|33|soft drink|soft drink
plume|33
bookmark|33
hand on lap|33
naranja academy school uniform|33|naranja academy uniform
camouflage jacket|33
dotted line|33|dashed outline|dotted outline
imminent anal|33
cephalopod eyes|33|octopus eyes
possessed|33
trash bag|33|garbage bag|garbage bags|rubbish bag|rubbish bags|trash bags|waste bag|waste bags
flock|33
extra mouth|33|multiple mouths
red border|33
side ahoge|33
hanasakigawa school uniform|33
applying makeup|33|putting on makeup
portrait (object)|33
red tail|33
ajirogasa|33
hand net|33
implied yaoi|33
holding cotton candy|33
masturbation through clothes|33|masturbation through clothing
monster energy|33
in water|33
green tunic|33
power suit|33|powersuit
leg between thighs|33
single stripe|33
tanzaku|33
chest of drawers|33|dresser
ankh|33|egyptian cross
strawberry hair ornament|33
torpedo launcher|33
salaryman|33|businessman|office man|salary man
slapping|33|slap
h&k hk416|33|hk416|m27 iar
aqua footwear|33|aqua shoes
prehensile tail|33
accidental exposure|33
utensil in mouth|33|fork in mouth|spoon in mouth
after rape|33|broken rape victim
scooter|33
orange sweater|33
cow|33
huge eyebrows|33
centauroid|33
sidewalk|33
vibrator cord|33
iphone|33
finger heart|33
rider belt|33|driver (kamen rider)
on rock|33
cum on self|33
comforting|33|consoling
calico|33
red hands|33
button eyes|33
cooler|33|cool box|ice box
anal hair|33
frottage|33|frotting
full-package futanari|33|full package futanari
campfire|33
white tube top|33
gradient legwear|33|gradient kneehighs|gradient leggings|gradient pantyhose|gradient socks|gradient thighhighs
heart collar|33
basketball uniform|33
pokedex number|33|pokemon number
aqua panties|33
arrow through heart|33
armpit cutout|33
fountain|33
overcoat|33
snorkel|33
double w|33
morning glory|33
duffel coat|33
no gloves|33
pink sky|33
blue tabard|33
lava|33|magma|molten rock
ribbon-trimmed dress|33
wrist bow|33
heckler & koch|33
ugly man|33
ammunition|33|ammo
yellow sky|33
cutting board|33|chopping board
split ponytail|33
tail between legs|33
finger to face|33
orange belt|33
purple scrunchie|33
cetacean tail|33|dolphin tail|narwhal tail|orca tail|whale tail (animal tail)
adam's apple|33
giving up the ghost|33
hands on own ass|33
green tail|33
runes|33
orange vest|33
dakimakura (object)|33
leather boots|33
tentacle pit|33
futa without pussy|33|newhalf|shemale
see-through jacket|33
hakurei reimu (cosplay)|33
lyrics|33|song lyrics
crane (machine)|33
playstation controller|33
lalafell|33
blending|33
sideless shirt|33
coffin|33
crystal hair|33
blank stare|33
two-tone cape|33
sakugawa school uniform|33
belly grab|33|tummy grab
makizushi|33|sushi roll
grey hairband|33
duster|33
reins|33
ninja mask|33
neck tassel|33
split screen|33
petals on liquid|33|petals on water|rose petal bath
daruma doll|33
ornate border|33|complex border|detailed border
breast cutout|33
thighhighs over pantyhose|33
breast conscious|33
denim jacket|33
short tail|33
fold-over boots|33
dark anus|32
furigana|32
telekinesis|32|object manipulation
shuka high school uniform|32
shirt grab|32
holding beachball|32
print headwear|32|print hat
black hood|32
bouncing ass|32
scar on mouth|32|mouth scar
april fools|32
looking at breasts|32|staring at breasts
sharp toenails|32|pointy toenails
torn jacket|32|ripped jacket
arthropod limbs|32|arthropod legs|insect arms|insect legs|spider arms|spider legs
weight conscious|32
holding envelope|32
fur cape|32
torn scarf|32|ripped scarf
school briefcase|32
flaming weapon|32|burning weapon|fiery weapon|fire weapon|flame weapon
fish print|32
holding megaphone|32
stream|32|creek
tarot (medium)|32
legs folded|32
arms around waist|32
yellow leotard|32
purple ascot|32|purple jabot
untying|32
two-tone hairband|32
purple one-piece swimsuit|32|purple swimsuit
snail|32
cursor|32|mouse pointer
pornography|32
jimiko|32
tomoeda elementary school uniform|32
fumo (doll)|32
drawing sword|32
grey tank top|32
guided breast grab|32
light censor|32
alternate weapon|32|alternative weapon|/awe
unicorn|32
hand on own forehead|32
santa boots|32
polka dot headwear|32|polka dot hat
dice hair ornament|32
motorcycle helmet|32
shark costume|32
monkey ears|32
hitting|32
gladiator sandals|32|gladiator boots
black veil|32
hands on feet|32
puppet strings|32|puppet string
dildo riding|32
clapping|32|clap
machine|32|machines
kanabou|32|kanabo
yo-yo|32|yoyo
in-universe location|32
boxer briefs|32
single horizontal stripe|32
clock tower|32
race vehicle|32
food-themed clothes|32|food themed clothes
eyelid pull|32
asa no ha (pattern)|32
holding pizza|32
tokyo-3 middle school uniform|32|tokyo-3 middle school uniform (evangelion)
perpendicular paizuri|32
bar stool|32
armored gloves|32
2014|32
pink cape|32
yellow butterfly|32
frilled ascot|32
summer festival|32
anchor print|32
white snake|32
animal on lap|32
wing ornament|32
wrist wrap|32|wrist wraps
mole above mouth|32
oven mitts|32|oven mitt|oven mittens
blue tank top|32
soda bottle|32|coke bottle
canvas (object)|32
on motorcycle|32
uvula|32
ballet|32
popsicle in mouth|32
pixiv logo|32
bamboo broom|32|bamboo-shafted broom
kouhaku nawa|32
truth|32
white leg warmers|32
balancing|32|balance
borrowed design|32|borrowed costume
brushing another's hair|32
clothes|32
orange ascot|32
new school swimsuit|32
pentacle|32
dropping|32
heartbeat|32
camouflage pants|32
hanbok|32
faux figurine|32
round window|32
tulip hat|32
star tattoo|32
breast expansion|32
ema|32
futa on male|32
yellow-tinted eyewear|32
gold footwear|32
mechanical eye|32|cybernetic eye
thread|32|threads
clitoris piercing|32|clit piercing
popcorn|32
ootachi|32|nodachi|oodachi
eyewear hang|32|eyewear on clothing
saw|32
looking outside|32|looking out window
sponge|32
grey capelet|32
curry rice|32
pinstripe jacket|32
flashback|32
holding riding crop|32
champagne|32
bikesuit|32|biker suit|bike suit
just the tip|32
traffic cone|32|pylon (traffic)|road cone|traffic cones
athletic leotard|32|ballet leotard|gymnast leotard
icho private high school uniform|32
a certain high school uniform|32
holding notebook|32
pinching sleeves|32|sleeve hold
bilingual|32
impossible swimsuit|32
tracen swimsuit|32
smoke trail|32
sorcerer's sutra scroll|32
honeycomb (pattern)|32
glowing butterfly|32
bad end|32
yin yang orb|32
burnt clothes|32|burned clothes
robot animal|32|animal robot|mechanical animal
heart maebari|32
analog clock|32
star ornament|32
rolling suitcase|32
ass support|32
bishamonten's pagoda|32|jeweled pagoda
cross-laced sleeves|32
italian flag|32
round-bottom flask|32|florence flask
bartender|32
yordle|32
milking machine|32
tropical drink|32
head on hand|32
sundae|32
hauchiwa|32
adapted turret|32
black armband|32
paw print background|32|paw background
long labia|32
donation box|32|saisen-bako
glowing hair|32
torn leotard|32|ripped leotard
camcorder|32
tail ring|32
vampire costume|32
pink ascot|32|pink jabot
grey wings|32|gray wings
animal skull|32
cardigan around waist|32
livestream|32|streaming|twitch stream
corded phone|32
sparse chest hair|32
climbing|32
prison clothes|32|prisoner uniform|prison uniform
eggplant|32|aubergine
lace gloves|32
kimono skirt|32
winding key|32|wind-up key
outstretched leg|32|leg outstretched
puffy cheeks|32|puffed cheeks|puffing cheek
tall|32
sick|32
black tube top|32
brown nails|32|brown fingernails
liquid hair|32|water hair
spaceship hair ornament|32
yellow raincoat|32
picnic|32
tsukinomori school uniform|32
scarf over mouth|32
island|32
fiery horns|32|burning horns|fiery horn|fire horns
yellow border|32
shoulder holster|32|armpit holster
sweet lolita|32
multicolored kimono|32|multicolored yukata
sobu high school uniform|32
candy wrapper|32
single thigh boot|32
grey theme|32|gray theme
no testicles|32
huge moon|32
detective|32
penis peek|32
hands on own stomach|32
hospital bed|32
kesa|32
usekh collar|32|egyptian collar
kimono pull|32
chalk|32
kaiju|32|kaijuu
eden academy school uniform|32|eden academy uniform
paper airplane|32|paper plane
combat boots|32
qr code|32
sparkle print|32
ribbed bodysuit|32
battle rifle|32
food stand|32
hamaya|32
single epaulette|32
wetsuit|32
wig|32
boobplate|32
napkin|32
hooded cardigan|32
black umbrella|32
half-spread pussy|32
frilled sailor collar|32
cat ear hairband|32
folding chair|32
stealth sex|32|hidden sex
hat tip|32|tipping hat
elezen|32
androgyne symbol|32
steampunk|32|steam punk
kissing hand|32|hand kiss
\o/|32
holding ribbon|32
blue sports bra|32
glomp|32
potara earrings|32
washing machine|32
jujutsu tech uniform|32
mouth pull|32
pocky in mouth|32
gold crown|32
streetwear|32|urban style
manga cover|32|tankoubon cover
circled 9|32|(9)
baggy clothes|32
akanbe|32|eyelid pull
noose|32
tied jacket|32
bunny day|32
headless|32
ammunition belt|32|ammo belt
chocolate on breasts|32
tube dress|32
propeller|32
green hakama|32
butterfly net|32|bug net
shoulder sash|32
watermelon bar|32|suika bar|watermelon popsicle
tight dress|32
two-tone hoodie|32
ruler|32
pants tucked in|32|pants in boots
riding pokemon|32
sperm cell|32
halter shirt|32
torn gloves|32|ripped gloves
pouring onto self|32
side drill|32
belt boots|32|buckled boots
brown choker|32
2013|32
pizza slice|32|slice of pizza
eye of horus|32|eye of wadjet|eye of wdjat|eye of wedjat
back-seamed legwear|32|back seamed legwear
box of chocolates|32|chocolate box
v-shaped eyes|32
single wrist cuff|32|single wristcuff
cum in clothes|32|cum inside clothes|cum inside thighhigh|cum under clothes
ribbed leotard|32|leotard sweater
training bra|32
potato|32|potatoes
ass shake|32|shaking ass|twerk|twerking
orange sleeves|32
pennant|32
green cloak|32
bus stop|32|busstop
on car|32
holding drumsticks|32
hot dog|32|hotdog
cocktail|32
rainbow hair|32
gem (symbol)|32|diamond (emoji)|diamond (symbol)
buster sword|32
stained panties|32
shaking|32
two-tone sports bra|32
character age|32|age
chimney|32
short-sleeved sweater|32|short sleeve sweater
inkwell|32|ink bottle
aviator sunglasses|32|aviator glasses
under kotatsu|32
bad perspective|32
dark areolae|32
runny makeup|32|mascara smear|ruined makeup
fake cover|32
argyle thighhighs|32
poster (medium)|32
lace-trimmed gloves|32
bamboo steamer|32
kepi|32
tutu|32
jojo pose|32
condom belt|32
diving mask on head|32
mole on stomach|32
yarn|32
aqua gloves|32
diagonal-striped bowtie|32
hourglass|32
lord camelot (fate)|32
cross pasties|32|x pasties
underbutt|32|gluteal fold peek
laundry|32
twitter strip game|32|twitter strip game (meme)
brown panties|32
dandelion|32|dandelions
honey|32
orange tail|32
devil fruit power|32
unitard|32
pointy breasts|32|torpedo breasts|very perky breasts
historical name connection|32|historical reference connection
haniwa (statue)|32
genderswap (otf)|32
vibrator in thighhighs|32
side-tie peek|32
excalibur morgan (fate)|32|dark excalibur|excalibur morgan
uva academy school uniform|32|uva academy uniform
holding jewelry|32
crystal earrings|32
colored nipples|32
decepticon|32
square|32
spray can|32
bored|32
squinting|32|squint|squinted eyes
tented shirt|32
playstation portable|32|psp
pancake stack|32|stack of pancakes
holding letter|32
brown leotard|32
orange panties|32
short sidetail|32
screwdriver|32|screw driver
multiple hairpins|32
comparison|32
drying hair|32
tail around own leg|32
bear boy|32
silver trim|32
easel|32
huge testicles|32
bicorne|32|bicorne hat
messenger bag|32
heart-shaped lock|32
flower on head|32
raimon|32
bowlegged pose|32
telescope|32
no blindfold|32
2012|32
holding chocolate|32
footwear ribbon|32|boot ribbon|shoe ribbon
weasel ears|32|stoat ears
heart in heart hands|32
frog print|32
arms between legs|32
grey cape|32
radio|32
green sclera|32
red outline|32
ruffling hair|32|hair tousle|hair tussle
grimoire|32
thai text|32|thai
bird mask|32
snake hair|32|gorgon|medusa
expressive clothes|32
breasts on table|32
shiny legwear|32
henshin|32|transformation sequence|transformationsequence
front slit|32
shell bikini|32|seashell bikini|seashell bra|shell bra
onesie|32
bandolier|32
ace of hearts|32
saliva drip|32
tapir tail|32
no mask|32
unworn dress|32|dress removed
undead|32
red robe|32
torn panties|32|ripped panties
official alternate color|32
fur-trimmed collar|32
broken heart|32
half mask|32
struggling|32|struggle
wooden chair|32
multiple heads|32|extra heads
hand rest|32
zabuton|32|seiza pillow
spell card|32|spellcard
covering one eye|32|covering eye
glowing wings|32
core crystal (xenoblade)|32
watermelon slice|32
gift bag|32
green belt|32
spoiler (automobile)|32
braided sidelock|32
side cape|32|single-shoulder cape
two-sided dress|32
energy drink|32
egg hair ornament|32
ready to draw|32
inline skates|32|roller blades|rollerblades
fish boy|32|fishman
onmyouji|32
hat over one eye|32
zun (style)|32|oota jun'ya (style)
pink gemstone|32
crayon|32|crayons
soccer|32|football
nipple jewelry|32
crotchless pantyhose|32
pendulum|32
coin on string|32
age regression|32|de-aging
hands on own breasts|32
kourindou tengu costume|32
character censor|32
teruterubouzu|32|rain doll
soap censor|32|censor soap
native american|32
oda uri|32
frilled headwear|32
head chain|32
elbows on table|32
wall clock|32
no tail|32
cursive|32
drill ponytail|32
frilled camisole|32
grand piano|32
jacket over swimsuit|32
lace-trimmed choker|32
grocery bag|32
hair extensions|32
shinda sekai sensen uniform|32
family crest|32
corn|32|maize
bandaged wrist|32
gills|32
barbed wire|32|razor wire
smokestack hair ornament|32
french text|32|french
mithra (ff11)|32|mithra
loose shirt|32|loose blouse
wrestling ring|32
2010|32
antique firearm|32
shuujin academy school uniform|32|shuujin academy uniform
upshorts|32
asymmetrical sidelocks|32
art nouveau|32|alphonse mucha (style)|mucha style
orange rose|32
nippleless clothes|32|nippleless clothing
dumpling|32|dumplings
holding fireworks|32|holding sparkler
alternate muscle size|32
pinned|32
anchor necklace|32
simple bird|32
polka dot swimsuit|32|polka-dot swimsuit
green pantyhose|32
floating scarf|32|flowing scarf
kirin (armor)|32
partially shaded face|32
green tank top|32
crotch cutout|32|heart crotch cutout
pickaxe|32|pick-ax|pickax|pick-axe|pick axe
shopping|32
tennis ball|32
saiyan armor|32
archery|32
chin strap|32
slashing|32|slash
tengu|32
v over mouth|32
sleeved leotard|32
pursed lips|32
chinese new year|32|lunar new year
snowball|32
hakama shorts|32
snack|32|snacks
pet bowl|32|dog bowl|food bowl
window (computing)|32|pop-up window
clothes between thighs|32|clothing between thighs
blue pajamas|32
screw|32
sand sculpture|32
military combat uniform|32
mismatched eyebrows|32
convenience store|32|konbini
horn ring|32
boar|32|boars
plaid panties|32
kiyosumi school uniform|32
legs over head|32
racecar|32
purple cardigan|32
glowing horns|32
green headband|32
fuuin no tsue|32
single hair tube|32
seaweed|32
electric plug|32
plaid hat|32
bandaged chest|32
from outside|32
multiple monochrome|32
living clothes|32
musou isshin (genshin impact)|32
large ears|32|big ears
holding legs|32
floating weapon|32
child's drawing|32|child drawing
penises touching|32|penis touching
crocodilian tail|32|alligator tail|crocodile tail
audience|32
affectionate|32
no eyepatch|32
linked piercing|32|linked piercings
object head|32
sailor moon redraw challenge (meme)|32|sailor moon redraw challenge
two-tone legwear|32
german flag|32
clear sky|32
crocs|32
pencil case|32
holding branch|32
crazy|32|insane|yangire
toilet paper|32
k/da (league of legends)|32|kda
ice skates|32
washing|32
diamond (gemstone)|32
double vertical stripe|32
lactation through clothes|32
chinese hairpin|32
chat log|32
cracked wall|32
cowboy boots|32
hard hat|32|construction helmet|hardhat|safety helmet
holding sex toy|32|holding dildo
grey serafuku|32
leg wrap|32|leg wraps
2011|32
consensual tentacles|32|consentacles
single shoulder pad|32
toe ring|32
hanten (clothes)|32
side slit shorts|32
high-waist pantyhose|32
title parody|32
odd one out|32
holed coin|32|50 yen coin|5 yen coin|cash (chinese)
unworn coat|32|coat removed
holding another's leg|32
papakha|32
evangelion (mecha)|32
shoulder cannon|32
rope belt|32|rope sash
amulet|32
leather pants|32
through medium|32
flower in eye|32
pinwheel|32|paper windmill
green armband|32
smoking barrel|32|smoking gun
nursing handjob|32
hand on own elbow|32|elbow on own hand
aria company uniform|32
knotted penis|32
astronaut|32|cosmonaut
cross choker|32
acoustic guitar|32
unzipping|32
in cup|32|girl in a cup
lyre|32
red feathers|32
frilled wrist cuffs|32
holding behind back|32|behind back|object behind back
toilet use|32|using toilet
dithering|32
aestus estus|32
hanging plant|32
doily|32
wheat|32
bad food|32|food of doom
butter|32
diamond hair ornament|32
cherry hair ornament|32
wading pool|32|inflatable pool|kiddie pool|wadingpool
nearly naked apron|32|nearly nude apron
tumblr username|32
hand on ground|32
glowing tattoo|32
ojou-sama pose|32|noblewoman's laugh
broken weapon|32
high-low skirt|32|short front long back skirt
nose ring|32|septum piercing
flower choker|32
uchikake|32|wedding kimono
bandaid on forehead|32
stalk in mouth|32|grass in mouth|straw in mouth|twig in mouth|wheat in mouth
ink tank (splatoon)|32
o-ring belt|32
hair on horn|32
hoodie lift|32
yellow tank top|32
kine|32|mochi mallet
purple serafuku|32
brown border|32
anchor choker|32
sword behind back|32
shinai|32|bamboo sword
cropped arms|32
theft|32|stealing
brown collar|32
coke-bottle glasses|32|spiral glasses|swirly glasses
holding suitcase|32
condom box|32
hands on ground|32
holding money|32|holding banknote
warning sign|32|caution sign
nanairogaoka middle school uniform|32
pool of blood|32|blood pool|puddle of blood
green horns|32
adjusting legwear|32|adjusting pantyhose|adjusting thighhigh|adjusting thighhighs
hatsuboshi gakuen school uniform|32
chaldea logo|32
wakizashi|32
hooded bodysuit|32
human scabbard|32|sword out of chest
leopard tail|32
diamond hairband|32
very wide shot|32
clothes between breasts|32|clothing between breasts
two-tone coat|32
berry (pokemon)|32
arched crown|32
light machine gun|32
recorder|32
arm between legs|32
leash pull|32
body armor|32
determined|31
reindeer|31
tearing clothes|31
purple collar|31
star of david|31
hologram|31
saddle|31
jockstrap|31
glaive (polearm)|31|glaive
sideways hat|31
hand under shirt|31|hand in shirt|hand up shirt
lowleg pants|31
vore|31
upshirt|31
duel academy uniform (yu-gi-oh! gx)|31
thermometer|31
crumbs|31
white mittens|31
bayonet|31
between pectorals|31|between pecs
strap lift|31
black scales|31
lattice|31|chinese window
vertical-striped pants|31
owl ears|31
exposed pocket|31|pockets visible
cat ear legwear|31|cat band legwear
clown|31
spaghetti|31
bullet hole|31|bullet holes
under tree|31
santa gloves|31
flower over eye|31
easter egg|31
holding teapot|31
long sidelocks|31
swimsuit cover-up|31|cover-up
pushing|31|push
gaming chair|31|gamer chair
kiwi (fruit)|31|kiwifruit
bo staff|31
frilled jacket|31
spiked hairband|31
papers|31
adjusting necktie|31
pigeon|31
chalice|31|goblet|grail
holding frying pan|31
sukajan|31|souvenir jacket
single garter strap|31
pointed crown|31
ribbon braid|31
brick floor|31
weightlifting|31|lifting weights
m1911|31|colt m1911
\n/|31
red mittens|31
panties on head|31
shirt under shirt|31
wet dress|31
shrimp tempura|31|fried shrimp
pill earrings|31
biting ear|31|ear bite|ear biting
too many watermarks|31
print shorts|31
mash kyrielight (dangerous beast) (cosplay)|31
crt|31|old television
hands on another's hips|31
fanning self|31
rocket|31|rockets
blue bandana|31
cum on pussy|31
griffin & kryuger military uniform|31|griffin and kryuger military uniform
swim cap|31|swimcap|swimming cap
cutting hair|31|haircut
buruma pull|31|burumapull
yarn ball|31|yarnball
flaming sword|31|burning sword|fiery sword|fire sword|flame sword
cartoon bone|31
post-apocalypse|31|post-apocalyptic
star pasties|31
jewel under eye|31
ad|31|advertisement|advertising
flying kick|31|jump kick
fatui coat|31
halo behind head|31
hands on another's thighs|31
tentacles under clothes|31
crystal ball|31
playing|31
solid circle pupils|31|(o) (o)
uncommon stimulation|31
coin hair ornament|31
holding remote control|31|holding remote
multicolored cape|31
bag of chips|31
objectification|31
ar-15|31
logo parody|31
official alternate hair color|31
finger frame|31|finger camera
medallion|31
vignetting|31
super saiyan 1|31
stitched mouth|31
animal slippers|31
art brush|31
brick|31|bricks
pearl hair ornament|31
holding wrench|31
holding skull|31
commissioner name|31
traditional chinese text|31|traditional chinese
hand on another's hand|31
eldritch abomination|31
black sky|31
on stool|31
kamiyama high school uniform (hyouka)|31|kamiyama high school uniform
vaulting horse|31|tobibako
paper stack|31
hand on wall|31|hands on wall
panther ears|31
electrical outlet|31|electrical socket|electric socket|power outlet|power socket
metal skin|31|metallic skin
holding detached head|31|holding head|holding severed head
skull ornament|31
single boot|31
aquarium|31
breastfeeding|31|breast feed|breast feeding|suckle
fake nails|31|fake fingernails
heart pendant|31
facepalm|31
moth|31
purple pupils|31
apartment|31
grey suit|31
metal hairband|31
purple tongue|31
keizoku military uniform|31
blue trim|31
cd|31
arm cuffs|31
waiter|31
detached hair|31
flower bracelet|31
segmented comic|31
dress pants|31
ghost pose|31
square neckline|31
motherly|31
presenting pussy|31
beans|31|bean
cheekbones|31
zora|31
green visor|31
facebook username|31
levitation|31
red oni|31
floating island|31
striped hairband|31
tools|31|tool
studded bracelet|31
swinging|31
lightsaber|31
prototype design|31|prototype
checkered flag|31
orange socks|31|orange kneehighs
rook (chess)|31
stain|31
glass bottle|31
koi|31|koi (fish)
panicking|31|panic
polka dot legwear|31|polka-dot legwear
long nose|31
polka dot skirt|31
pravda school uniform|31
shell necklace|31|seashell necklace
paint splatter on face|31|paint on face
hospital gown|31
green scrunchie|31
ornate ring|31|gem ring|gemstone ring
war|31
diaper|31
precum drip|31
print hoodie|31
dorsiflexion|31|toe-point up
galaxy expedition team survey corps uniform|31
lute (instrument)|31
drum (container)|31|metal drum|oil barrel|oil drum
blind|31
blue camisole|31
galaxy|31|galaxies
ribbon-trimmed headwear|31
alice (alice in wonderland) (cosplay)|31
amplifier|31|amp|amplifier (instrument)
blue shawl|31
grill|31|barbecue (object)|bbq (object)
police badge|31
torn bodystocking|31
miku day|31|mikupa
patchwork clothes|31
kamiyama high school uniform (project sekai)|31|kamiyama high school uniform (sekai)
gathers|31
purple-framed eyewear|31|purple-framed glasses
sheikah|31
holding crepe|31
splash page|31
pussy juice drip through clothes|31
christmas present|31|christmas gift
holding creature|31
grey leotard|31|gray leotard
hair dryer|31|blow dryer|blowdryer|hairdryer
split theme|31
sauna|31
bean bag chair|31|beanbag chair
bow skirt|31
spanish text|31|spanish
blood on ground|31|blood on floor|bloody ground
adidas|31
they had lots of sex afterwards (meme)|31|they had lots of sex afterwards
jaguar tail|31
black eyeshadow|31
toast in mouth|31
bird boy|31
hand mirror|31
bus|31
tongs|31
head on chest|31
blue hood|31
jiangshi costume|31
kikumon|31
cross-laced top|31|cross-laced shirt
embroidery|31
polka dot shirt|31|polka dot blouse
bishop (chess)|31
pants under skirt|31|skirt over pants
narration|31
martial arts belt|31
musical note print|31
noh mask|31
bulletin board|31|corkboard|corkboard
hand focus|31|hands focus
platform boots|31
hanetsuki|31
spreader bar|31|spread bar
cum on pectorals|31|semen on pecs
melon|31
breast padding|31|bra padding|bra stuffing|breast pad|breast pads|breast stuffing|fake breasts
cleaver|31
open bodysuit|31
ring hair extensions|31
champion uniform|31
unworn backpack|31|backpack removed
hairjob|31
propeller fighter|31
kissing penis|31|penis kiss
onii-shota|31
wavy eyes|31
hand to head|31
bridal legwear|31
arm above head|31
blowing|31
naked overalls|31|nude overalls
between toes|31
white corset|31
2009|31
drugs|31
lace-trimmed hairband|31
houndstooth|31
cable tail|31
rayman limbs|31
hand on glass|31|hands on glass
cum in nose|31
print sleeves|31
alphes (style)|31
high tops|31
four-leaf clover hair ornament|31
shared speech bubble|31
object focus|31
chimera|31
lighthouse|31
black outline|31
boxcutter|31|box cutter|utility knife
tantou|31
wall of text|31
coconut|31|coconuts
bear costume|31
yellow trim|31
infinity symbol|31|infinity
handstand|31|standing on hands
ear protection|31
abuse|31
animal on arm|31
vertical-striped bikini|31
two-handed handjob|31|two handed handjob
green-tinted eyewear|31
opened by self|31
acorn|31|acorns
maid day|31
hair flip|31
black bandeau|31
wallet|31
layered shirt|31|layered blouse
kabuto (helmet)|31|kabuto|samurai helmet
jersey maid|31
gerudo|31
queen (chess)|31
cheek pull|31|cheek tug
striped hoodie|31
covering ass|31
fur cloak|31
jester|31
year of the rat|31
miyamasuzaka girls' academy school uniform|31|miyamasuzaka girls' academy uniform
pink horns|31
alpaca ears|31
<|> <|>|31
yume kawaii|31
pixelated|31
stone stairs|31
messy room|31
red petals|31
animal ear hood|31
guided penetration|31
purple rope|31
mismatched sclera|31
long neck|31
ladybug|31
conductor baton|31|baton (conducting)|baton (instrument)
aqua hat|31
otaku|31
in palm|31
implied fellatio|31
puff and slash sleeves|31
hammock|31
blue helmet|31
multicolored scarf|31
two-finger salute|31
string bra|31
vanishing point|31
sparkling aura|31
<o> <o>|31|<o><o>
holding plectrum|31|holding guitar pick
latex legwear|31
cross-laced slit|31
taimanin suit|31
lone nape hair|31
arm on knee|31
forced orgasm|31
roundel|31
peony (flower)|31
teardrop tattoo|31
goat|31
sitting on table|31
aurora|31|aurora borealis|northern lights
clownfish|31
hat on back|31|hat around neck|hat behind back
licking armpit|31|armpit licking
dashed eyes|31|dash eyes|line in eye
orange cape|31
tentacles on male|31|tentacles with male
ice cream float|31
print necktie|31
king (chess)|31
good end|31
nata (tool)|31|hatchet (oriental)|oriental hatchet
sparse stubble|31
playing sports|31|sport|sports
crane game|31|claw crane|claw machine|ufo catcher
bound together|31|tied together
collared capelet|31
text messaging|31|messaging|texting
zeon|31
triple penetration|31
on roof|31
multiple legs|31
racerback|31
forehead tattoo|31
nipple clamps|31
holding microphone stand|31
holding coin|31
green tea|31
masochism|31
spit take|31
fishnet socks|31
long earlobes|31|earlobes|stretched earlobes
personality switch|31|body swap|body switch|personality swap
dirt|31
torn swimsuit|31|ripped swimsuit
anal fluid|31
hitodama print|31
symbolism|31|symbolic
half-skirt|31
shell hair ornament|31|seashell hair ornament
white sarong|31
above clouds|31
presenting ass|31
merchandise|31
blood bag|31|blood pack
mochi trail|31
aqua kimono|31
satin|31
blood on leg|31|bloody leg
hogwarts school uniform|31
ao dai|31|vietnamese dress
white tiger|31
grey bowtie|31
hooded dress|31
before and after|31
thermos|31
erect clitoris|31|erect clit
heads-up display|31|heads-up-display|heads up display|hud
windowsill|31|window sill
saber (weapon)|31
height chart|31
pump action|31|pump shotgun
height|31
jacket pull|31
bike shorts under shorts|31
grenade launcher|31
hoop|31
punk|31
syrup|31
vibrator on nipple|31|nipple vibrator
copy ability|31
porch|31
rising sun flag|31|rising sun
sparrow|31
huge pectorals|31
saunders military uniform|31
analogous colors|31
pom pom beanie|31|bobblehat
shorts around one leg|31
sugar cube|31|sugar cube (object)|sugar cubes
splatter|31
holding mop|31
steak|31
nib pen (object)|31|dip pen|fountain pen
hand on own ear|31|hand on ear|touching own ear
gold coin|31
licking foot|31|foot lick|foot licking
pointy hat|31
blue umbrella|31
bagged fish|31
pectoral press|31
off-shoulder one-piece swimsuit|31|off-shoulder swimsuit
nintendo ds|31|ds|nds
onion|31
cat bag|31|cat backpack
pink hakama|31
dog penis|31
single arm warmer|31
barefoot sandals (jewelry)|31|barefoot sandals
energy beam|31
bubble tea challenge|31|tapioca challenge
group hug|31
survey corps (emblem)|31
ipod|31
misunderstanding|31
age comparison|31
perfume bottle|31
implied fingering|31
sideless dress|31
rice on face|31|rice on cheek
bird print|31
grey flower|31
public use|31
missile pod|31|rocket pod
clawed gauntlets|31
urethral insertion|31|urethral object push
dragging|31|drag
sticky note|31|post-it
ofuda on head|31
sequential|31
aqua hairband|31
holding toy|31
virgin destroyer sweater|31
testicle sucking|31|ball sucking|sucking testicles
chocobo|31
maneki-neko|31|beckoning cat|maneki neko
toga|31
pier|31
kimono lift|31
paper crane|31|origami crane
swiss roll|31|roll cake
hooded track jacket|31
red nose|31
multi-strapped panties|31
crocodilian|31
handprint|31|hand print
lizard|31
bib|31
sidelocks tied back|31
foam|31
looking through own legs|31|looking through legs
holding footwear|31
storefront|31
tape measure|31|measuring tape
license plate|31
radiation symbol|31|nuclear|nuclear symbol
blue suit|31
watching television|31|watching tv
aqua gemstone|31
angora rabbit|31
purple hakama|31
ankle grab|31
hole|31
kishimen hair|31
turtleneck jacket|31
dissolving|31
how to|31|howto|tutorial
zodiac|31
naked scarf|31|nude scarf
black wrist cuffs|31
ace of spades|31
strapless one-piece swimsuit|31|strapless swimsuit
bear tail|31
very long beard|31
wringing clothes|31
holding chain|31
cum in container|31
sitting backwards|31|backwards sitting
rubber gloves|31
player 2|31
onbashira|31
white sky|31
rabbit hat|31|bunny hat
duel disk|31
rounded corners|31
cargo pants|31
male underwear pull|31|boxers pull|briefs pull|underwear pull (male)
index fingers raised|31
detached ahoge|31
hair color connection|31
breast milk|31
dress swimsuit|31
energy cannon|31
facing up|31
holding cake|31
cum inflation|31
rhodes island logo (arknights)|31|rhodes island logo
hand on headphones|31
dirty feet|31
wrapped candy|31
snowflake background|31
karaoke|31
skull necklace|31
kaleidostick|31
pink umbrella|31
skeleton print|31
cat costume|31|cat suit
hat with ears|31|hat ears
dudou|31|du dou
chocolate cake|31
glass shards|31
crotch focus|31
floating card|31|falling card
st. gloriana's (emblem)|31
bc freedom military uniform|31
gokkun|31|cum drinking
nejiri hachimaki|31
green pupils|31
radish|31
blue outline|31
hand on another's ear|31|touching another's ear
reptile girl|31|lizard girl
riding bicycle|31
portal (object)|31|dimensional hole
pink sash|31|pink obi
lace-trimmed shirt|31|lace-trimmed blouse
glock|31|glock 17|glock 18c|glock 19
pet|31
bunching hair|31
salad|31
extra faces|31
hugging tail|31|tail hug
brown bra|31
fluffy hair|31
back-print panties|31
holding test tube|31
lying on lap|31
nissin cup noodle|31|cup noodle|nissin cup noodles
blue sweater vest|31
black eyeliner|31
sand castle|31|sandcastle
kissing neck|31|neck kiss
pinstripe suit|31
hand on table|31
eastern dragon horns|31
single knee pad|31
parrot|31
hand on floor|31
heart (organ)|31
simulated fellatio|31|oral object insertion
...?|31
arachne|31|drider
minotaur|31
underpec|31
uneven twintails|31|asymmetrical twintails
black slingshot swimsuit|31
hand over eye|31
grave|31
pineapple|31
plant roots|31|root|roots
penis on ass|31
red suit|31
peace symbol|31
pointing forward|31
bowler hat|31
mutual hug|31
on railing|31|sitting on railing
two-tone scarf|31
game boy|31|gameboy
harp|31
scribble censor|31
coat dress|31
candlelight|31
army|31
lop rabbit ears|31
squidbeak splatoon|31|agent 3
vertical-striped socks|31|vertical-striped kneehighs
boater hat|31
gold ring|31
pizza box|31
kessoku band|31
stuffed winged unicorn|31|stuffed alicorn
windmill|31|windmills
test plugsuit|31
boy sandwich|31|sandwich (male)
purple robe|31
oversized breast cup|31
tonfa|31
sleeve grab|31|sleeves grab|sleeve tug
red sports bra|31
orange jumpsuit|31
mmm threesome|31
borderless panels|31
chain headband|31
hollow eyes|31
melon bread|31|melonpan|meronpan
self-harm|31|self harm|self-injury|self-mutilation
flying paper|31
searchlight|31|searchlights
jeweled branch of hourai|31
jaguar print|31
sadism|31
yellow gemstone|31
mummy|31
spoken food|31|spoken meat
sleeveless bodysuit|31
4others|31
hololive idol uniform (origin)|31|hololive idol uniform|hololive origin outfit
net|31
kuji-in|31|hand seal|ninja hand gesture
giant monster|31
arm cutout|31
aqua halo|31
airship|31|airships|flying ship
covered testicles|31|testicles under clothes
pectoral focus|31
breaking|31|shattering
polar bear|31
stripper|31
skirt basket|31|dress basket|dress carry|skirt carry
wing brooch|31
parka|31
tag|31
marshmallow|31
bass clef|31
oohashi high school uniform|31
red brooch|31
character signature|31
double dildo|31
studded choker|31
severed limb|31|severed limbs
netnavi|31
caliburn (fate)|31|caliburn
food on breasts|31
food bite|31
sophist's robe (ff14)|31
green sweater vest|31
butterfly sitting|31|butterfly pose
ear birthmark|31
red cardigan|31
holding watermelon|31
crowbar|31
credits|31
blood on bandages|31|bloody bandages
holding bow (music)|31
hooded vest|31|hoodie vest
two-sided skirt|31
dvd cover|31
purple butterfly|31
kinchaku|31
hat tassel|31|tassel hat ornament
crane (animal)|31|crane (bird)
note|31
shimokitazawa high school uniform|31
apron lift|31
star-shaped eyewear|31
implied kiss|31
black male swimwear|31
gag harness|31
covering another's mouth|31
flying fish|31
holding scroll|31
cropped head|31
track and field|31
united states|31|america|america (country)|usa (country)
youtou high school uniform|31
omikuji|31
broken window|31
intestines|31
otter ears|31
puppy|31
koishi day|31
pelt|31|animal pelt
whiskey|31
red crown|30
scar on hand|30
plap|30
joestar birthmark|30
aqua bra|30
plastic bottle|30
green feathers|30
stitched arm|30
penis over eyes|30
gradient horns|30
bee|30
cut bangs|30
western comics (style)|30
gun to head|30
beetle|30
biting glove|30|glove bite|glove biting
catchphrase|30
sailor senshi|30
wet towel|30
alternate hair ornament|30
anemone (flower)|30
toilet stall|30|restroom stall|stall (toilet)
blue sarong|30
sports bra lift|30
negative space|30
green cardigan|30
cracked floor|30
polka dot ribbon|30
white day|30
falchion (fire emblem)|30
green one-piece swimsuit|30|green swimsuit
milky way|30
popped button|30|button pop|popped buttons
groom|30
skirt flip|30
duckling|30
wallpaper (object)|30
clothes tug|30
kamisato clan (emblem)|30
brown lips|30|brown lipstick
snow rabbit|30|snow bunny
baby bottle|30
ribbed socks|30
hand in own panties|30
sam browne belt|30
procreate (software)|30
panther girl|30
mannequin|30
holding fish|30
white scales|30
surcoat|30
checkered shirt|30|checkered blouse
ultra ball|30|hyper ball|ultraball
double horizontal stripe|30
fur-trimmed shirt|30
holding briefcase|30
golf club|30
mitre|30
red wine|30
stats|30
fleur de lapin uniform|30
ashford academy school uniform|30|ashford academy uniform
multiple torii|30
leotard peek|30
antique phone|30|antique telephone
hungry|30
oversized limbs|30
white bandeau|30
black shrug|30
wizard|30|sorcerer
h&k ump|30|hk ump|h&k ump40|h&k ump45|h&k ump9|ump
missing limb|30
cross-laced legwear|30
mast|30
pubic stubble|30|shaved
mouth piercing|30
like and retweet|30
gymnastics|30|gymnast
japan national police|30
gunblade|30
blood drip|30|dripping blood
sneezing|30|sneeze
gauze on cheek|30
no mole|30
floating book|30
humping|30
holding heart|30
massage|30
splattershot (splatoon)|30
tokyo (city)|30
finger to another's mouth|30|finger on another's lips
fur boots|30
holding swimsuit|30|holding bikini|holding bikini bottom|holding bikini top
holding lipstick tube|30
bloodshot eyes|30|bloodshot eye
sprinkles|30
shirt overhang|30
multicolored hairband|30
yellow feathers|30
hands on hilt|30
red track suit|30
flag background|30
dressing another|30
striped vest|30
multicolored hat|30
photorealistic|30
seatbelt|30
glory wall|30
fried chicken|30
inflatable raft|30
panzer iv|30|panzerkampfwagen iv|pzkpfw iv
female goblin|30|goblin female
penguin hood|30
two-tone one-piece swimsuit|30
arm around back|30
untied footwear|30|untied boots|untied shoes
camouflage headwear|30|camouflage hat|camouflage helmet
wa lolita|30
cellphone charm|30|phone charm
poke ball theme|30
guard rail|30
shotgun shell|30|shotgun shells
gradient wings|30
butterfly-shaped pupils|30
canopy bed|30|four-poster bed
compound eyes|30|insect eyes
mole on arm|30
mat|30
green eyeshadow|30
blue jumpsuit|30
tokisadame school uniform|30
crawling|30
anglerfish|30
ass-to-ass|30|ass to ass
fur jacket|30
merman|30
polka dot scrunchie|30
pagoda|30
hunched over|30
anzio military uniform|30
meta|30
short-sleeved jacket|30|short sleeved jacket
leather armor|30
food art|30
chained wrists|30
contrast|30
legband|30|leg band
testicle grab|30
holding burger|30
multi-strapped bikini top|30
flower in mouth|30
don't say "lazy"|30|don't say lazy
nipple pull|30
heart-shaped eyes|30|heart eye|heart eyes
eye reflection|30|reflective eyes
policeman|30|police-man|police man
holding with feet|30|foot hold
multiple riders|30|riding double
dress shoes|30
fidgeting|30|fidget
eyelash ornament|30
webbed hands|30
troll face|30|trollface
double \m/|30
hat belt|30
ticket|30
jetpack|30
pilot|30
ears visible through hair|30
lightning bolt print|30
thick chest hair|30
cigarette pack|30|cigarette box
beretta 92|30|beretta 92fs|beretta m9
bicycle basket|30
chemical structure|30|structural formula
chrysanthemum|30
trigram|30
nail bat|30|nailbat
hanging light|30
muzzle flash|30
hand wraps|30|handwraps
ivy|30
censored text|30
sling bikini top|30
bokken|30|wooden katana
knife sheath|30|knife holster
clothesline|30
torture|30
holding breath|30
otter|30
witch (madoka magica)|30
valkyrie|30
emotionless sex|30|expressionless sex
nebula|30
checkered sash|30|checkered obi
brazilian flag|30
official alternate eye color|30
decapitation|30
holding shovel|30
shoulder blush|30
easter|30
aqua leotard|30
materia|30
ring gag|30
orange leotard|30
dilation tape|30
looking at hand|30
holding cross|30
lap pillow invitation|30
white stripes|30
cream on face|30
bath stool|30
brown sash|30
hospital|30
menu board|30
casting spell|30
elephant|30
invisible man|30
sickle|30
sitting on shoulder|30
kaname-ishi|30|keystone
multicolored tail|30
soap bottle|30
braiding hair|30
varia suit|30
bathrobe|30
asymmetrical dual wielding|30
couter|30|cowter
leaf umbrella|30
holding mirror|30
whiteboard|30|markerboard
mount fuji|30
holding shirt|30
frozen|30
grey apron|30
winged heart|30
down jacket|30|puffer jacket
p90|30
fern|30
pelvic curtain lift|30
masked|30
patterned|30|pattern
holding photo|30
seal (animal)|30|seal
wispy bangs|30
behind-the-head headphones|30
panties under buruma|30
planet hair ornament|30
gao|30|rawr
greek toe|30
facing down|30
team 9 (touhou)|30|baquartet|team 9
bullying|30
japari bun|30
pegasus|30
gyaru v|30|gyaru peace
covering another's eyes|30
stopwatch|30
noses touching|30|eskimo kiss|nose-to-nose|nose to nose|nose touching
converse|30
kono lolicon domome|30
themed object|30
tweaking own nipple|30
raccoon|30
butterfly brooch|30
cat on shoulder|30
first aid kit|30|medical kit|medikit|medkit
bandaged fingers|30
panty lift|30
animal head|30
licking ear|30|ear lick|ear licking
clothed male nude male|30|clothed male naked male|/cmnm|cmnm|nude male clothed male
infirmary|30|nurse office|nurse's office
teeth hold|30
striped one-piece swimsuit|30|striped swimsuit
araki hirohiko (style)|30
ero guro|30|eroguro
cola|30
scylla|30|octopus girl
long ribbon|30
crotch zipper|30
spoken expression|30|spoken emoticon
single bare leg|30
horseshoe|30
exercise ball|30|balance ball|gym ball|yoga ball
ball and chain restraint|30
dotted background|30
plaid ribbon|30
vertical-striped shorts|30
french flag|30
deer tail|30|reindeer tail
white pubic hair|30
trophy|30
buruma aside|30
labret piercing|30
see-through body|30|translucent skin|transparent skin
cart|30
white shrug|30
isometric|30
honda|30
grey sweater vest|30
self hug|30
torn wings|30
futasub|30
holding pole|30
child carry|30
amesuku gyaru|30
holomyth|30
drawn ears|30
card parody|30
dragonfly|30
cum on legwear|30
knees out of frame|30
rabbit costume|30|bunny costume
kanba girls high school uniform|30
x3|30
speaking tube headset|30
sauce|30
jolly roger|30|pirate flag
two-tone thighhighs|30
box art|30|boxart
cauldron|30
croissant|30
holding spatula|30
fishing line|30|fishing lines
tamagoyaki|30|egg roll
virgin killer outfit|30
joy-con|30
loaded interior|30
outie navel|30
super saiyan 4|30
head on head|30|chin on head
curled up|30
wheelbarrow|30
track uniform|30
lightning bolt hair ornament|30
stuffed penguin|30
arm on another's shoulder|30|arm on shoulder
single bridal gauntlet|30|bridal gauntlet
mark under both eyes|30
ankle wrap|30|ankle wraps
storm|30
purple veil|30
pig ears|30
maple leaf print|30
thong aside|30
bindi|30
beer bottle|30
broccoli|30
mole on collarbone|30
after bathing|30|after bath|after shower
green armor|30
protecting|30|protect
playing guitar|30
huge dildo|30|large dildo
yellow outline|30
yellow pantyhose|30
red helmet|30
purple armor|30
two-sided cloak|30
monochrome background|30
hand on leg|30
used condom on penis|30|condom filling
blue veil|30
casino|30
mismatched earrings|30|asymmetrical earrings
raimon soccer uniform|30
nudist|30|naturism|nudism
argyle sweater|30
plaid bra|30
marking on cheek|30
nihonga|30
pink outline|30
keep out|30
night raven college uniform|30
bikini bottom pull|30
saiyan|30
elevator|30
band uniform|30
winged heart tattoo|30
through screen|30|coming out of screen
incoming hug|30
forked tail|30
wyvern|30
folded hair|30
midriff sarashi|30|sarashi (midriff)
japan|30
dock|30
pokemon move|30
metamoran vest|30
sayagata|30
dorsal fin|30
hexagon print|30
heart on chest|30
ring hair ornament|30
magical boy|30
vertical-striped kimono|30|vertical-striped yukata
nipple chain|30
reflection focus|30
ferret|30
weapon behind back|30
bandaid on thigh|30
folder|30|folders
starry hair|30
hands on another's chest|30
handsfree paizuri|30
breast poke|30
pink tank top|30
facing ahead|30
volleyball net|30
tea set|30
wanted poster|30|wanted
jungle|30
fake magazine cover|30
amazon position|30
pov across table|30
honeycomb background|30|hexagonal background|/honeycombbg
cuirass|30
strawberry panties|30|ichigo pantsu
little red riding hood (grimm) (cosplay)|30
roasted sweet potato|30|yakiimo
hair vines|30
frilled umbrella|30
two-tone sweater|30
triplets|30
green border|30
presenting breasts|30
multicolored leotard|30
kagami mochi|30
offering hand|30
record|30|lp record|records|vinyl disc
cleave gag|30|cleavegag|cleave gagged
holly hair ornament|30
blue pubic hair|30
lipgloss|30
jacket lift|30
hugging book|30|book hug
holding toothbrush|30
yellow camisole|30
prank|30
teardrop earrings|30
clock eyes|30|clock eyed
soviet|30|soviet union
mutual masturbation|30
brown neckerchief|30
holding necklace|30
toe cleavage|30
fist bump|30|brofist|fistbump
neck flower|30
makeup brush|30
surrounded|30
log pose|30
brown mittens|30
pumpkin hair ornament|30
holding magnifying glass|30
throwing knife|30|throwing knives
voile|30
adapted uniform|30
stained clothes|30
weasel tail|30|stoat tail
stuffed dog|30
camisole lift|30
unused tire|30|detached tire|tire|tires
food wrapper|30
sewing|30
soft serve|30
suicide|30
dawn|30
christmas stocking|30|stocking stuffer
high heel sandals|30
ashtray|30
cat mask|30
holding newspaper|30
pastry bag|30|frosting bag|piping bag
implied masturbation|30
sweater tucked in|30
orange headband|30
cum on eyewear|30|cum on glasses
holding skewer|30
holding map|30
telstar|30
black helmet|30
nyan|30
crazy straw|30
unworn hair ornament|30|hair ornament removed
shrugging|30
cobblestone|30
shopping cart|30|grocery cart|shopping trolley
green sash|30
white shawl|30
holding leg|30
unworn necktie|30|necktie off|necktie removed
overall skirt|30
van|30
weapon case|30|gun case
weasel girl|30
unworn bikini bottom|30|bikini bottom removed
cabbage|30
pink track suit|30
hishaku|30
crotch grab|30|bulge grab
arthropod boy|30|insect boy
restroom|30
kamaboko|30
ehoumaki|30|ehomaki
lowleg skirt|30
bikini shorts|30
medieval|30
two-tone necktie|30
holding key|30
season connection|30
green ascot|30|green jabot
naked tabard|30|nude tabard
double amputee|30
murder|30
cuff links|30|cuff-link|cuff link|cuff-links
hands in pocket|30
elvaan|30
model kit|30|plamo
armored leotard|30
single tear|30
horn grab|30
scratching head|30
bandaid on neck|30
fat rolls|30|fat folds
imperial japanese army|30
satin panties|30
math|30
star guardian (league of legends)|30
monkey boy|30
carapace|30
bulging eyes|30
absolutely everyone|30
paint on clothes|30
pumpkin hat|30
billboard|30
jam|30
unworn eyepatch|30|eyepatch off|eyepatch removed
broken mirror|30
lime (fruit)|30
ribbed thighhighs|30
ganguro|30
hakurei shrine|30
wide oval eyes|30
pom pom earrings|30
two-sided headwear|30
tuanshan|30
glitter|30
tribal tattoo|30
fascinator|30
laundry basket|30
cross-eyed|30|crossed eyes|cross eyed
studded collar|30
prostration|30|orz
changpao|30
armpit sex|30
removing jacket|30
nanodesu (phrase)|30
multicolored hoodie|30
holding glowstick|30|holding penlight glowstick
hedgehog|30
drugged|30
carousel|30|merry-go-round|merry go round
measuring|30
dogeza|30
starfish hair ornament|30
animal on hand|30
unworn shorts|30|shorts removed
fish bone|30|fishbone|fish bones|fishbones
surfing|30
walking on liquid|30|walking on water
brain|30
grid|30
glansjob|30
distortion|30
unworn bikini|30|bikini removed
penis in panties|30
nissan|30
alternate wings|30|alternative wings|/awi
checkered bow|30
booth seating|30|booth|restaurant booth
decora|30
bandaid on head|30
emo fashion|30
covering one breast|30|covering breast
purple cloak|30
face between breasts|30|face in breasts|motorboating
bear hood|30
joystick|30
adjusting panties|30
kotoyoro|30
holding ice cream cone|30
torn coat|30|ripped coat
black jumpsuit|30
riyo (lyomsnpmp) (style)|30
igote|30
half-erect|30
o-ring swimsuit|30
sparkle hair ornament|30
hashtag|30
aqua thighhighs|30
temple|30
captured|30
swastika|30
luna nova school uniform|30
scouter|30
toggles|30
fruit hat ornament|30
white garter belt|30
monk|30
number print|30
against fourth wall|30
shared object insertion|30|shared dildo|shared insertion
alternate pectoral size|30
vacuum cleaner|30|vacuum
striped hair|30
striped fur|30
wataboushi|30
warrior|30
screenshot inset|30|screencap inset
pravda military uniform|30
hyena ears|30
hook|30
diamond earrings|30
white babydoll|30
mira-cra park!|30
dynamic pose|30
blake bloom (wuthering waves)|30
red bandeau|30
listening to music|30
fitting room|30
grey cat|30
grey cloak|30
chess|30
mundane utility|30
worldwide miku|30|cultural miku|every country's miku|global miku|international miku|regional miku
butterfly tattoo|30
chihaya (clothing)|30
holding quill|30
playing piano|30
variable fighter|30
multiple necklaces|30
sheet ghost|30
low-cut armhole|30
chi-hatan military uniform|30
tri braids|30
pink arm warmers|30
hole on body|30
trash|30|garbage
one-piece thong|30
long toenails|30|long nails (toes)
hexagon hair ornament|30
holding trident|30
stiletto (weapon)|30
grey bag|30
hanami|30|cherry blossom viewing|flower viewing|ohanami
firelock|30
ketchup bottle|30
watching|30
han'eri|30|haneri
penis to breast|30|penis to nipple
taut leotard|30
male underwear peek|30|underwear peek (male)
single-shoulder shirt|30
eel|30|eels
face down|30|face on floor|face on ground
raspberry|30|raspberries
green rose|30
out of character|30
single ear down|30|ear down|unaligned ears
bent over furniture|30
chessboard|30
ball and chain (weapon)|30|ball and chain|meteor hammer
fingersmile|30|finger smile
naked cloak|30
black babydoll|30
ski goggles|30
red male underwear|30|red underwear (male)
waving arms|30
scoop neck|30
gumroad username|30
shiny and normal|30
micro bra|30
shield on back|30
flying teardrops|30
clothes pin|30|clothespin|clothes pins|clothespins|clothing pin
silver dress|30
safety glasses|30|shooting glasses
diving|30
mutton chops|30
body switch|30|body swap
aqua shorts|30
color trace|30
haramaki|30
invisible|30
arrancar|30
alternate species|30|alternate race
grey choker|30
after masturbation|30
baton (weapon)|30|nightstick|police baton|truncheon
condensation|30
unworn jewelry|30|jewelry removed
green bandana|30
1970s (style)|30|70's|70s
cloth|30
happy aura|30
medium sideburns|30
cute & girly (idolmaster)|30|cute and girly (idolmaster)|cute & girly(idolmaster)
broken armor|30|torn armor
smartphone case|30
full-length mirror|30
glowing flower|30
bound torso|30
smelling clothes|30|clothes sniffing
white hanfu|30
st. theresa's girls academy school uniform|30
magician|30
fiery tail|30|fire tail|flaming tail
self-harm scar|30
prison|30|jail
round table|30
locomotive|30
white nightgown|30
baseball (object)|30
super soaker|30
checkered dress|30
glowing hand|30
maria the ripper|30
combat knife|30
alternate body size|30
war hammer|30|warhammer
abandoned|30
snake earrings|30
print sarong|30
marriage proposal|30|proposal
handshake|30|shaking hands
peach hat ornament|30
yin yang print|30
knight (chess)|30
rust|30
body horror|30
holding bra|30
vertical-striped panties|30
mizu happi|30|yamakasa
panties under shorts|30
tying|30
canned coffee|30
cello|30|violoncello
runny nose|30|nose drip|nosedrip
star wand|30
floating rock|30
fiery wings|30|fire wings
gesugao|30
black hands|30
chuunibyou|30
standard bearer|30
polka dot pajamas|30
front-hook bra|30
accident|30
forced smile|30
heart lock (kantai collection)|30
meteor shower|30
cash register|30
paw print pattern|30
entangled|30|tangled up
shoulder plates|30
pink trim|30
green fire|30
digital dissolve|30
taut swimsuit|30
step-siblings|30
police car|30
see-through veil|30
covered clitoris|30
wafer stick|30|cookie straw
red carpet|30
carton|30
kanshou & bakuya (fate)|30|kanshou & bakuya
chili pepper|30|chili
flak jacket|30
hair between breasts|30
armpit hair peek|30
fur-trimmed thighhighs|30
power connection|30|element connection
single head wing|30
flapping|30
red tabard|30
bandana around neck|30
volcano|30
ankle bow|30
white leggings|30
tambourine|30
rash guard|30|swim shirt
lolidom|30
credits page|30
on scooter|30
fanged bangs|30
fur cuffs|30
panda hood|30
wing ears|30
ambiguous red liquid|30
torn cloak|29
muzzle (mask)|29
mullet|29
calligraphy|29
goat boy|29
walther|29
cupboard|29
dungeon|29
2b (nier:automata) (cosplay)|29
st. chronica academy school uniform|29|st. chronica academy uniform
sukusuku hakutaku|29
chikan|29
object on breast|29
holding plant|29
cutting|29
holding surfboard|29
floating headgear|29
rei no pool|29|hanazono room|that pool|the usual pool
nipple cutout|29
frontless outfit|29
single bare foot|29|single barefoot
holding own foot|29
print sweater|29
compass|29|compasses
microwave|29
z-ring|29
rice hat|29
afterglow|29
inktober|29
crushing|29|crush
white undershirt|29
flippers|29|swimfins
sextuplets|29
helmet over eyes|29
holding carton|29
shippou (pattern)|29
coffee pot|29
multitasking|29
bacon|29
hand on railing|29|holding railing
holographic monitor|29|holographic display|holographic screen
piano keys|29
foot worship|29
cross-laced skirt|29
colored speech bubble|29|colored thought bubble
panther tail|29
aqua skin|29
toyota|29
motosu school uniform|29
italian text|29|italian
frog girl|29
village|29
ear chain|29
pushing away|29
reverse spitroast|29
creature on head|29
tart (food)|29
lazy eye|29
broken sword|29
odaiba girls high school uniform|29
refraction|29
ahoge wag|29
adjusting scarf|29
sky print|29
arm over head|29
nintendo 3ds|29
bolt (hardware)|29|bolt|bolts
masu|29
strapless bottom|29
coconut tree|29
table humping|29|table sex|tablesex
eastern dragon tail|29
karate gi|29
braces|29
battleship|29
butterfly ornament|29
scratching cheek|29
tooth|29
tengu mask|29
elbow on knee|29
clothes theft|29|clothes thief|clothing thief
red star|29
toddlercon|29|toddlersex
thick arm hair|29
unfastened|29|unclasped|unhooked
knives between fingers|29
qingxin flower|29
backless swimsuit|29
cyber fashion|29
wrong foot|29|wrong feet
blue visor|29
dragon ears|29
purple border|29
aqua flower|29
2005|29
interior|29
qixiong ruqun|29
cumdump|29
pinstripe pants|29
fishnet sleeves|29
holding another's foot|29
giant male|29
character charm|29|character keychain
bamboo shoot|29|bamboo sprout
eye black|29
exploding clothes|29
fingering through panties|29
arm across waist|29
cork|29
kitten|29|kittens
depressed|29
aviator cap|29
pendant watch|29
paralyzer|29
kappa|29
tripod|29
moon phases|29|lunar phases
stitched torso|29
fried rice|29
holding pocky|29
urinal|29
shared earphones|29
cast|29
bust cup|29|alcohol between breasts|breast cup|breasts cup
rice paddy|29|rice field
face in pillow|29
licking another's neck|29|licking neck
two-tone kimono|29
cracked glass|29|cracked lens
red scales|29
bralines|29
heart hair|29
arcade cabinet|29
drowning|29
nazi|29
male on futa|29
frilled armband|29
brown ascot|29|brown jabot
holding egg|29
black leg warmers|29
triangular eyewear|29
stuffed panda|29
training corps (emblem)|29
penlight (glowstick)|29
spiked ear piercing|29
urban|29
victorian|29
2008|29
weapon focus|29|weapon sheet
muffin top|29
tape bondage|29
closet|29
kousaka kirino's school uniform|29
lane line|29
poppy (flower)|29
holding scepter|29
keyblade|29
orange goggles|29
bathhouse|29|public bath|sento
2007|29
tsab ground military uniform|29
fur-trimmed leotard|29
undone neck ribbon|29
black arm warmers|29
polaroid photo|29|polaroid
orca|29|killer whale|orca whale
spade hair ornament|29
lying on water|29
railroad crossing|29|railway crossing|train crossing
german flag bikini|29
detached leggings|29
fish tank|29|fishtank
rural|29|countryside
mane|29
bun with braided base|29
aqua sleeves|29
oar|29|boat paddle
finger sucking|29|finger suck|sucking finger
saunders school uniform|29
ray gun|29|raygun
hope's peak academy school uniform|29|kibougamine gakuen school uniform
pantyhose under swimsuit|29
blob|29
pink sports bra|29
orange pupils|29
canteen|29
bipod|29
black tiara|29
beach mat|29
sexual coaching|29|coaching (sexual)
congratulations|29
scalpel|29
disguise|29
rectangular halo|29|square halo
m16|29
bridal lingerie|29
brown flower|29
covered penetration|29
shoulder guard|29
phoenix|29
amusement park|29
holding torch|29
holding flute|29|holding recorder
wheat field|29
paint can|29|paint bucket
yellow one-piece swimsuit|29|yellow swimsuit
bird on arm|29
side part|29
handjob gesture|29
rotary phone|29
gingham|29
space print|29
whip marks|29|whipmarks
lillian girls' academy school uniform|29|lillian girls' academy uniform
orange horns|29
green jumpsuit|29
holding gem|29|holding gemstone
martial arts|29
see-through sarong|29|translucent sarong
licking breast|29|breast lick|breast licking
sainan high school uniform|29
electric bass guitar|29
kerchief|29
crosshatching|29
latex leotard|29
plaid shorts|29
cyrillic|29
kariyushi shirt|29
pregnancy test|29
kickboard|29|wakeboard
graduation|29
holding whisk|29
bishamonten's spear|29
single-shoulder dress|29
dissolving clothes|29|dissolving clothing
lifebuoy ornament|29
shamoji|29|rice paddle|rice spoon
monkey girl|29
clarent (fate)|29|clarent
in heat|29
rerebrace|29
orange coat|29
at computer|29
incoming kiss|29
miracle mallet|29
quadruple amputee|29
long scarf|29
fender stratocaster|29|stratocaster
translucent|29
flamethrower|29
tickling feet|29|foot tickling
vehicle and personification|29
wakamezake|29|lap cup|lapcup|liquid between thighs|thigh cup
grimoire of alice|29
pawn (chess)|29|pawn
casing ejection|29
glove bow|29
implied pregnancy|29
umbrella over shoulder|29
hand on own crotch|29
coat partially removed|29
unworn footwear|29|footwear removed
crisis management form (machimazo)|29
water lily flower|29
dating|29|going on date
pinstripe dress|29
food packaging|29
meadow|29
black bird|29
black coat (kingdom hearts)|29|organization xiii uniform
bridle|29
fur shawl|29
digital clock|29
mechanic|29
corsage|29|flower in breast pocket
playground|29
red shawl|29
orange halo|29
game screenshot inset|29
sailor swimsuit (idolmaster)|29
weights|29
missing tooth|29|missing teeth
pitcher (container)|29|pitcher
azumanga daioh's school uniform|29
tape on nipples|29
ass tattoo|29
brazilian flag print|29
head steam|29
veiny hands|29
eyes in shadow|29
sewing needle|29|sewing needles
prison cell|29|jail cell
thick navel hair|29
groceries|29
paizuri invitation|29
dollar sign|29|$
tickling armpits|29|armpit tickling
white bandana|29
grabbing another's ear|29|ear grab|ear pull
lace sleeves|29
leaning on table|29
breaker gorgon|29
gold armlet|29
dodging|29
slim legs|29
leaf background|29|/leafbg
self cosplay|29
black vs white|29|white vs black
kyuudou|29|kyuudo
cartridge|29
elbow on table|29
archon mark|29
detached hood|29
fading|29
penis shadow|29
pet food|29|cat food|dog food
holding dog|29
qi lolita|29
right-over-left kimono|29
fluorescent lamp|29
side-tie shirt|29
fishnet bodysuit|29
flower on liquid|29
torn bike shorts|29|ripped bike shorts
sitting sideways|29
striped coat|29
middle ring|29
sky lantern|29
holding lighter|29
normal suit|29
stained sheets|29
fast food uniform|29
keizoku school uniform|29
circle formation|29|circular formation|radial layout
grey ascot|29|grey jabot
musket|29
stomping|29|stomp
unworn goggles|29|goggles off|goggles removed
optical sight|29
shirt around waist|29
audio jack|29|headphone jack|jack plug
belt skirt|29|beltskirt
fist pump|29
different shadow|29
hand grip|29
chakram|29
skirt under dress|29
neta|29
high five|29|highfive
golden arms|29
market stall|29|stall|stall (market)
animal helmet|29
fake halo|29
undersized breast cup|29
sad smile|29
expression chart|29
choke hold|29
hogtie|29
exoskeleton|29
hands on shoulders|29
holding bell|29
blue bird|29
wind turbine|29
hair over one breast|29
mtu virus|29
coin purse|29
print swimsuit|29
oven|29
visual novel|29|dating sim
dark clouds|29
pokemon focus|29
mg42|29
wiping mouth|29
cassock|29
remembering|29|memory
ainu|29
shiny swimsuit|29
foreplay|29
race bib|29
lance of longinus (evangelion)|29|lance of longinus
pendant collar|29
hands on own legs|29
yellow sailor collar|29
shampoo bottle|29
black hole|29
orange bra|29
whip sword|29
holding crossbow|29
popsicle stick|29
holding spring onion|29
sock pull|29
red pubic hair|29
anal only|29
chastity cage|29
holding rope|29
hedgehog girl|29
see-through panties|29|sheer panties
dream soul|29
movie poster|29
yami kawaii|29|menhera kei
covering own ears|29|covering ears|hands over ears
right-to-left comic|29
holding with tail|29|tail hold
zero gravity|29
travel attendant|29|stewardess
holographic clothing|29
multicolored ribbon|29
night vision device|29|night vision goggles
flailing|29
blood on chest|29|bloody chest
official art inset|29
jump rope|29|skipping rope
rhine lab logo|29
suspenders slip|29
broken eyewear|29|broken glasses
print mug|29
wedge heels|29
wet skirt|29
cross-laced cutout|29
skull on head|29
gingerbread man|29
centipede|29
widow's peak|29
full composition|29
reloading|29
amestris military uniform|29
belt chain|29
pearl thong|29|beaded panties
anchor ornament|29
holding marker|29
crescent necklace|29
chest tuft|29
bee girl|29
two-tone pants|29
aunt and niece|29
brass knuckles|29
gae dearg (fate)|29|gae dearg
muffin|29|muffins
shorts tan|29
bandaged foot|29|bandaged feet
indian clothes|29
holding crowbar|29
bonsai|29
white jumpsuit|29
egg laying|29|egglaying|oviposition
yumi (bow)|29
shaking head|29
blue male underwear|29|blue underwear (male)
clown nose|29
:c|29
purple apron|29
golden apple|29
neck garter|29
country connection|29
very long tongue|29
price tag|29
disembodied eye|29|floating eye
propeller hair ornament|29
scar on back|29
person on head|29
cock ring|29|penis ring
reverse fellatio|29
year of the pig|29|year of the boar
mud|29
chocolate making|29
fireball|29|fire ball|fireball (fire)|fireballs
narutomaki|29|naruto (food)
powering up|29
vehicle interior|29
doodle inset|29
stirrup footwear|29
female butler|29
catsuit|29
walker (robot)|29|walker
holding notepad|29
two-tone wings|29
hoyofair|29
food name|29
translucent bunnysuit|29
fusuma|29
meka (overwatch)|29
year of the dog|29
rabbit on head|29|bunny on head
baking|29
purple tabard|29
undersized animal|29
sweater pull|29
banana peel|29
facebook logo|29
orange apron|29
blue male swimwear|29
letter hair ornament|29
otter tail|29
snow leopard tail|29
aqua trim|29
worm|29|worms
transparent censoring|29
stakes of purgatory|29
concrete|29
ring necklace|29
waist ribbon|29
ak-47|29
military operator|29|operator
limiter (tsukumo sana)|29
party|29
holding candle|29
scale armor|29
erlenmeyer flask|29|conical flask
heart-shaped gem|29
hands on another's waist|29
cockroach|29|cockroaches|roach|roaches
long horns|29
skating|29
shirt partially tucked in|29|shirt half tucked in
konohagakure shinobi uniform|29
mole on pussy|29
halfling|29
josou seme|29
blue wrist cuffs|29
temari ball|29
wardrobe error|29
vertical-striped headwear|29|vertical-striped hat
cat on lap|29
emoticon|29
playing with another's hair|29
flat chest grab|29|flat grab
sparse navel hair|29
holding watering can|29
moose ears|29
red camisole|29
rainbow background|29|/rainbowbg
covering with blanket|29|tucking in
obese|29
ooarai (emblem)|29
fallen angel|29
minigun|29
manta ray|29
gun on back|29|rifle on back
fruit on head|29
moth girl|29
ligne claire|29
saliva on penis|29
poleyn|29
assisted rape|29
frilled wristband|29
snow leopard ears|29
wreckage|29
vertical foregrip|29
owl girl|29
throat microphone|29
ai ai gasa|29|love umbrella
kadomatsu|29
mole above eye|29
weapon bag|29|shinai bag|sword bag|weapon cover bag
thumbs down|29
squeezing|29|squeeze
holding flask|29
twintails day|29
biwa lute|29
balance scale|29|balance scales
y2k fashion|29|y2k (fashion)
peony print|29
oonusa|29
no hair ornament|29
grilling|29|barbecue (activity)|bbq (activity)
nipple-to-nipple|29|nipple to nipple
single fishnet legwear|29
vertical-striped sleeves|29
high-visibility clothing|29
sheep tail|29
cerise bouquet|29
shoujo kitou-chuu|29|girls are praying
blowing smoke|29
hawk|29
white tunic|29
comet|29
clueless|29|oblivious
leaf hat ornament|29|hat leaf
saint quartz (fate)|29|saint quartz
heart-shaped boob challenge|29
aegis sword (xenoblade)|29
holding binoculars|29
spoken zzz|29
blood on breasts|29|bloody breasts
movie theater|29|cinema
red butterfly|29
candelabra|29
mole on armpit|29|mole on armpits
toriyama akira (style)|29
multicolored bowtie|29
fleur-de-lis|29|fleur de lis
cleaning rag|29|dustcloth|rag
saury|29
spiral|29
breast strap|29
holding menu|29
blue innertube|29
duct tape|29
bull|29|bulls|ox|oxen
mini witch hat|29
spiked pauldrons|29
fingers to cheeks|29
lipstick mark on penis|29
empire waist|29
two-tone hat|29
request inset|29
green sky|29
fur-trimmed bikini|29
monster focus|29
cervical penetration|29
hands on own chin|29
sixteenth note|29|semiquaver
anti-aircraft gun|29|aa gun
green robe|29
basketball jersey|29
washing hair|29
dark room|29
ear scrunchie|29
print scarf|29
oyakodon (sex)|29
towel around waist|29
black bandana|29
wiping|29
on tank|29
hair over face|29
cow costume|29
black keys (type-moon)|29|black key|black keys|black keys (fate)
small nipples|29
cardigan vest|29
print pants|29
iridescent|29
too literal|29
presenting removed panties|29|presenting panties
white mouth|29
claw foot bathtub|29
band (music)|29|band
wax seal|29|sealing wax
hololive idol uniform (bright)|29|hololive bright outfit
recurring image|29|copy-paste|copy-pasted|copy-pasting
mask lift|29
implied extra ears|29|pointless headphones
tactile paving|29
checkered hairband|29
circle facial mark|29
pink sweater vest|29
lead pipe|29
;(|29
black overalls|29
ankle garter|29
sabaton|29
prehensile ribbon|29
plumeria|29
fur-tipped tail|29
hieroglyphics|29
multicolored stripes|29
padlocked collar|29
jug (bottle)|29|jug
desert eagle|29
green scales|29
dragon ball (object)|29|dragonball (object)
snake print|29|snakeskin print
cum through clothes|29
armbinder|29|monoglove
starlight academy school uniform|29|starlight academy uniform
evoker|29
seal impression|29
originium arts (arknights)|29
waist sash|29
wide face|29|wideface
orange gemstone|29
hand in another's panties|29
poker table|29
large horns|29
mami mogu mogu|29
poke ball (legends)|29
futanari pov|29
asymmetrical arms|29
blowhole|29
panties over pantyhose|29
flat screen tv|29
reptile boy|29|lizard boy
adjusting buruma|29
menacing (jojo)|29|gogogogo
selfie stick|29
mansion|29
senbei|29|rice cracker|senbei (food)
print footwear|29
super saiyan blue|29|super saiyan god super saiyan
holding feather|29
purple pubic hair|29
shindan maker|29
peacock feathers|29
mauser 98|29|gewehr 98|type 24 (chiang kai-shek rifle)|wz.29
print socks|29
inconvenient breasts|29
tofu|29
bc freedom school uniform|29
energy blade|29
penis measuring|29
yellow capelet|29
stitched leg|29
flying button|29
dollchestra|29
pink sclera|29
single mechanical hand|29|mechanical hand
cross-laced bikini|29
changing room|29
dragon tattoo|29
penguin costume|29|penguin suit
team skull|29
penis tentacle|29|penis tentacles
soy sauce|29
excessive pussy juice|29
pants around one leg|29
drawn whiskers|29
high-visibility vest|29|safety vest
cowboy|29|cowboys
blood in mouth|29
orange cat|29
stahlhelm|29
hand over another's mouth|29
grey one-piece swimsuit|29|grey swimsuit
hat over eyes|29
pocari sweat|29
arcade|29
aristocratic clothes|29
pink butterfly|29
oversized forearms|29
food on hand|29|food on finger
dark labia|29|dark pussy
numbers (nanoha)|29
yakisoba|29
sobbing|29
blue mittens|29
front-print panties|29
kirisame marisa (cosplay)|29
seishou elementary school uniform|29
flattop|29|flat top
tucked penis|29|cock-tail|penis tucking
horn hairband|29
living room|29
beaker|29|beakers
blood on wall|29|bloody wall
implied after sex|29
high belt|29
melting halo|29|dripping halo
frilled straps|29
tennis|29
immobilization|29
holding baby|29
white pajamas|29
shinigami|29
gesture|29|gesturing
lace-trimmed collar|29
tile ceiling|29
vibrator in thigh strap|29
cherry print|29
large syringe|29|giant syringe
heart-shaped buckle|29|heart buckle
holding blanket|29
yellow headband|29
drum magazine|29
purple bag|29|purple backpack|purple handbag
stitched neck|29|neck stitches
germany|29
leggings under shorts|29
screenshot background|29|screencap background
compression shirt|29
hands on another's back|29
double exposure|29|image fill
singlet|29
pixie cut|29
flintlock|29
game development department (blue archive)|29
package|29
pickup truck|29
anchor earrings|29
convertible|29
wooden horse|29
covered anus|29
sparse arm hair|29
crotchless pants|29
strong|29
sweater jacket|29
scorpion tail|29
pyramid (structure)|29|pyramid
cardiogram|29|ekg|electrocardiogram|heart monitor
camera around neck|29|camera hanging from neck|camera on neck
brown feathers|29
unhappy|29
scar on shoulder|29
eye print|29
pirate costume|29
feet on chair|29|foot on chair
crescent rose|29
fly|29|flies
imminent hug|29|incipient hug
cloud tattoo|29
missing eye|29
eclipse|29
unworn thighhighs|29|thighhighs removed
kaname madoka (cosplay)|29
beach volleyball|29
fanning face|29
load bearing equipment|29
stacking|29
doorknob|29
hanging scroll|29|wall scroll
stile uniform|29
luminosite eternelle|29
floating skull|29|flying skull
spread navel|29
shark print|29
binary|29
holding chainsaw|29
wolf costume|29
transmission tower|29|electricity pylon
tied ears|29
camouflage shirt|29
rosary|29
extra pupils|29|extra irises|multiple pupils
holding reins|29
skeletal arm|29|skeletal arms
licking testicle|29|ball licking|lick balls|licking testicles|testicle licking
ankleband|29
panties over garter belt|29
running track|29|track
military dress uniform|29
armpit focus|29
snow globe|29
stocks|29
dry humping|29|clothed humping
christmas wreath|29
orange sclera|29
team magma|29
persimmon|29
bc freedom (emblem)|29
toothpick|29
cross-body stretch|29
spray bottle|29
crutch|29|crutches
front-tie bra|29
windsock|29
o-ring harness|29
hairstyle switch|29
multiple unit train|29
carried breast rest|29
white arm warmers|29
side-tie swimsuit|29
map (object)|29
subscribestar username|29
yandere trance|29
purple tank top|29
video game cover|29|game cover
souryuu asuka langley (cosplay)|29|soryu asuka langley (cosplay)
shark fin|29
hashitsuki nata|29|nose hatchet
argyle cutout|29
cowering|29
flirting|29
daikon|29
screen light|29|monitor light
buried|29
rooster|29
hangar|29
face punch|29|face punching|punch to face
signpost|29
bear panties|29|kuma pantsu|kumapantsu
scars all over|29|too many scars
brown shawl|29
turtleneck bodysuit|29
takeuchi takashi (style)|29
afterword|28
awning|28
object in pocket|28
can't be this cute|28
rape face|28|rapeface
sharingan|28
flaming hand|28|burning hand|burning hands|fiery hand|fiery hand|fire fist|fire fist
glass table|28
scribble|28
comiket|28
checkered legwear|28
mosin-nagant|28
holding jar|28
curious|28|curiosity
piledriver (sex)|28
uncle and niece|28
white flag|28
gem hair ornament|28
orange juice|28
horse boy|28|horse man
mousetrap|28|mouse trap
heart hands failure|28|heart hand thumb up duo
broken mask|28
homu|28
sitting on branch|28
ascot between breasts|28
pillory|28
nail polish bottle|28
bat ornament|28
rina-chan board|28
text print|28
control rod (touhou)|28|control rod
hat bell|28
grey camisole|28
incoming punch|28|punching at viewer
creature on shoulder|28
rattle|28
spray paint|28
grape hair ornament|28
lime slice|28
shogi|28|shougi
sway back|28
announcement celebration|28
dirigible|28|blimp|zeppelin
kittysuit|28
neon palette|28
striped pajamas|28
racing suit|28
side-tie skirt|28
akatsuki uniform|28
film strip|28|filmstrip
aqua sailor collar|28
2006|28
familiar|28
school of fish|28
sitting on water|28
clothed robot|28
hand on another's knee|28
glands of montgomery|28
drain (object)|28
chocolate banana|28|choco banana|chocobanana
biting neck|28|neck bite|neck biting
headphones removed|28
starting future (umamusume)|28|common race outfit (umamusume)
nipple rub|28
magnet|28|magnets
fruit cup|28
brown pubic hair|28
glasgow smile|28|chelsea smile
penis on pussy|28
fur choker|28
tooth earrings|28
bouncing|28|bounce
female service cap|28
maracas|28|maraca
torn socks|28
stamp mark|28
fishbowl|28|fish bowl
suikawari|28|watermelon splitting game
dullahan|28
floating neckwear|28|floating bowtie|floating neck ribbon|floating necktie
container|28
white helmet|28
yumenosaki school uniform|28
smegma|28
cheek rest|28
catching|28
hugging own tail|28
housewife|28|house wife
mimic|28
penis under another's clothes|28|penis under clothes
grey eyeshadow|28
nerv|28
bokura wa ima no naka de|28
seraph|28|seraphim
stomach growling|28|stomach growl
sharing food|28
bird hair ornament|28
earth federation|28
depth charge|28
holding necktie|28
flagpole|28
ghost hair ornament|28
mugshot|28|criminal photo|mug shot|prison photo
seed|28|seeds
kiwi slice|28
white bridal gauntlets|28
bars|28
chipmunk ears|28
loving aura|28
ambrosia (dungeon meshi)|28
dinosaur tail|28
implied cunnilingus|28
static|28|noise (crt)
fortified suit|28
itan private high school uniform|28
joker (playing card)|28|joker (card)|joker card
coffee table|28
multicolored necktie|28
orange border|28
chicken leg|28|chicken drumstick
aroused nosebleed|28
chibi on head|28
wok|28
tantrum|28
bag over head|28
baseball jersey|28
collar jewel|28
to be continued|28
holding handcuffs|28
morrigan aensland (cosplay)|28
boutonniere|28|lapel flower
balaclava|28
japan self-defense force|28
blocking|28
striped neckerchief|28
sinking|28
vodka|28
plague doctor mask|28
inflatable whale|28
unworn pants|28|pants removed
chocolate syrup|28
front-seamed legwear|28
circular saw|28
bandages over clothes|28
holding another's tail|28
hand on hand|28
trolling|28
holding comb|28
hinamatsuri|28
green brooch|28
dualshock|28
xiao guan (headdress)|28
wide brim|28
pov across bed|28
feet on table|28
barbell|28
brown robe|28
komainu ears|28
mutual orgasm|28
bus interior|28|inside bus
arms on knees|28
eggshell|28
rubik's cube|28
color contrast|28
gaijin 4koma (meme)|28|gaijin 4koma|gaijin4koma
senkou hanabi|28|senko hanabi
grey male underwear|28|grey underwear (male)
heart belt|28
kamina shades|28|kamina glasses
bald eagle|28
arguing|28
super mushroom|28
glass door|28
cherry tomato|28
smelling penis|28
pinup (style)|28
whale hair ornament|28
strawberry slice|28
grenade pin|28
naked capelet|28
henshin pose|28
glowing mouth|28
purple headband|28
table tennis paddle|28|ping-pong paddle|ping pong paddle|ping-pong racket|ping pong racket|table tennis racket
organs|28
character hood|28
deviantart logo|28
chest guard|28
waving arm|28
holding whistle|28
holding mahjong tile|28
burnt|28|burned
tarot card|28|tarot (card)
udon|28
dusk ball|28|dark ball
sailor collar lift|28
chipmunk girl|28
swirl|28
multicolored flower|28
manboobs|28
kataginu|28
book on lap|28
low poly|28|polygonal
on box|28
gigantamax|28
selection university military uniform|28
ass press|28
lifted by tail|28|tail lift
lifeguard|28
folded clothes|28
too many cats|28
interview|28
sparse leg hair|28
boulder|28
clinging|28
queen of spades symbol|28
goat tail|28
episode number|28
wet floor|28
front zipper swimsuit|28
xiangyun|28|whorled clouds
la grondement du haine|28
wet face|28
bellflower|28
mole on shoulder|28
animal hair ornament|28
enema|28
stuffed frog|28
game boy (original)|28
lotus leaf|28
bisexual male|28|bisexual (male)
glass slipper|28
judgement armband (toaru)|28
floral print dress|28
print ribbon|28
foot dangle|28
pin|28|pins
year of the rooster|28
tomato slice|28
torn hat|28
single knee boot|28
digital thermometer|28
yuki onna|28
wrist straps|28
brushing own hair|28
butterfly earrings|28
pink fire|28|pink flame
cum bubble|28
waffle|28|waffles
trowel|28
yellow umbrella|28
train station platform|28
stuffed unicorn|28
mamemaki|28
spacecraft interior|28|inside spacecraft|space craft interior
flaming eyes|28|burning eyes|fiery eyes|fiery eyes
feet only|28
black trim|28
u.n. spacy|28
ribbon-trimmed capelet|28
vehicle name|28
mask over one eye|28
wrist cutting|28|cut wrists
spread armpit|28|armpit spreading
moegi high school uniform|28|kin-iro mosaic high school uniform
champagne bottle|28
scratching|28
strawberry cake|28
fur bikini|28
sleigh|28
holding sketchbook|28|holding sketchpad
himejoshi|28
funeral dress|28|mourning dress
backless panties|28|assless panties
obidome|28
quad drills|28
jaguar girl|28
cattail|28|bulrush|cattail (plant)
shirt under dress|28
cosmos (flower)|28
ejaculation under clothes|28
problem solver 68 (blue archive)|28
green outline|28
gradient skirt|28
salmon run (splatoon)|28|salmon run
arm pouch|28
welsh corgi|28|corgi
time stop|28
submarine|28
gleam|28
long eyebrows|28
comic cover|28
footwear flower|28|shoe flower
diorama|28
red corset|28
imitating|28|mimicry
see-through one-piece swimsuit|28
dog hair ornament|28
polearm behind back|28
whistling|28
arm on own head|28|arm on head
unworn necklace|28|necklace removed
latex thighhighs|28
vomiting|28|puking
golem|28
trapped|28
lace background|28
bad leg|28
box tie|28
natsuiro egao de 1 2 jump!|28
furoshiki|28
bikini under shorts|28
energy weapon|28
black bustier|28
holding shower head|28
over the knee|28
heart-shaped ornament|28
black nightgown|28
bident|28
heart panties|28
measurements|28
bkub (style)|28
color timer|28
lgbt pride|28
white rabbit (animal)|28
chisel|28
penis over one eye|28
european architecture|28
nightstand|28|bedside table|night table
food insertion|28|food in pussy
usb|28
zenra|28
aqua pants|28
cum on floor|28
pee stain|28
lace-trimmed headwear|28
aqua vest|28
symmetrical pose|28
dying|28
koinobori|28|carp streamer|koi streamer
very hairy|28
aqua scarf|28
white hakama|28
scanlines|28
wall lamp|28
arrow in body|28
fever|28
two-tone shorts|28
twig|28
red tube top|28
rolling|28
baseball stadium|28
sukeban|28
red panda ears|28
shakujou|28|khakkhara|priest staff (buddhist)|shakujo|sounding staff
heavy|28
hand over face|28
red streaks|28
horned hood|28
cartoonized|28
x fingers|28
mortarboard|28|graduate cap|graduation cap
hedgehog boy|28
spider print|28
broad shoulders|28
asahi breweries|28|asahi (beer)
poison|28
original race uniform (umamusume)|28
wrist flower|28
mint|28
chiton|28
hedge|28|hedge (plant)
shoulder peek|28
moe moe kyun!|28|moe moe kyun
lonely|28
slug|28
gradient ribbon|28
biting own finger|28
studying|28
holding flower pot|28
winged halo|28
iei|28|funeral photo|mourning photo
stuffed bird|28
poi|28
swallowing|28
fox hair ornament|28
triangle facial mark|28
shuangyaji|28
laboratory|28
gorilla|28
bead choker|28
arm sling|28|sling (medical)
green pajamas|28
brown serafuku|28
front-to-back|28
pectoral docking|28|pectoral to pectoral
purple sclera|28
crown hair ornament|28
jacket over shoulder|28
spines|28
pear|28
zipper skirt|28
hook hand|28
gambeson|28|arming doublet
stop sign|28
orange tank top|28
pink feathers|28
holding paddle|28
striped arm warmers|28
mailbox (incoming mail)|28|letterbox (object)|mailbox
winking (animated)|28|winking
horned hat|28
shirt bow|28|bow shirt
pussy focus|28
suneate|28
plackart|28
lampshade|28
horned mask|28
sprite|28|game sprite|sprites
lei|28
kagura suzu|28
multicolored halo|28
heavenly boat maanna|28
heart straw|28
markings|28
black bikini bottom|28
trinity general school swimsuit|28
lowleg shorts|28
bone necklace|28
single sandal|28
hands on headphones|28
pink headband|28
severed hair|28
arms on table|28
armored bodysuit|28
wooden box|28
trying on clothes|28
toothpaste|28
ginkgo tree|28|gingko tree|ginkgo
barcode scanner|28
holding mallet|28
c-string|28
alternate facial hair|28
long fingers|28
a (phrase)|28|a
leopard girl|28
two-tone veil|28
ikea shark|28|blahaj
cream puff|28|cream puffs|profiterole
pleading face emoji|28|pien
taichou haori|28
asymmetrical pants|28
5others|28
glory hole|28|gloryhole
paper texture|28
public vibrator|28
pointing down|28
unworn scarf|28|scarf removed
twitter x logo|28
hole in chest|28
cuisses|28
toothbrush in mouth|28
colored stripes|28
riverbank|28
greek cross|28
sprout|28
reaching towards another|28
puppet rings|28
plant hair|28|leaf hair
incense|28
quad braids|28
brown suit|28
racetrack|28
jack-o'-lantern hair ornament|28
water yoyo|28
hanafuda|28
chocolate chip cookie|28
breast pillow|28
cheese trail|28
lipstick mark on face|28
holding carrot|28
penguin girl|28
laser sight|28
yatai|28
cum on fingers|28
grey sclera|28
blue petals|28
holding club|28
russian flag|28
against window|28
hatsumoude|28
lace border|28
unworn hairband|28|hairband removed
stapler|28
unkempt|28
hylian shield|28
winged hair ornament|28
typing|28
face in ass|28|head between ass
icicle|28|icicles
v4x|28
x arms|28
sheep costume|28
simulacrum (titanfall)|28
ribbon earrings|28
dongtan dress|28|dongtan lady (k pring) (cosplay)
adjusting footwear|28
object floating above hand|28
paint on body|28
green trim|28
megurigaoka high school uniform|28
holding scarf|28
fabulous|28
holding torpedo|28
byakugan|28
gold belt|28
animal around neck|28
multiple hands|28
russia|28
bruce lee's jumpsuit|28
pipe in mouth|28
piano bench|28
glove pull|28
intertwined tails|28
white armband|28
long arms|28
cryokinesis|28|cryomancy|ice magic|ice manipulation
criss-cross straps|28
oxygen mask|28
tickling sides|28
magatama hair ornament|28
gyaruo|28|male gyaru
tall grass|28
on water|28
primarch|28
shared blanket|28
satellite dish|28
rubbing|28
studded gloves|28
gae buidhe (fate)|28|gae buidhe
toolbox|28
arm on table|28
cat's cradle|28|string figure
vertical-striped vest|28
aztec|28
kobeya uniform|28
patterned hair|28|print hair|textured hair
blue oni|28
tiger costume|28|tiger suit
two-tone vest|28
green hood|28
mousepad (object)|28
flower focus|28
crucifixion|28
greenhouse|28
unworn bowtie|28|bowtie removed
yokosuka girls marine high school uniform|28
hoshi no tsue|28
holding pregnancy test|28
traffic|28
blue blood|28
cum in cup|28|cum in glass
torn bikini|28|ripped bikini
colored eyepatch|28|aqua eyepatch|blue eyepatch|brown eyepatch|green eyepatch|orange eyepatch|pink eyepatch|purple eyepatch|red eyepatch|yellow eyepatch
hiding behind another|28
bruised eye|28|black eye|black eye (injury)
chrysanthemum print|28
morning glory print|28
tsumami kanzashi|28
two-tone panties|28
grey outline|28
pants under dress|28
kafuu chino's school uniform|28
bubble background|28
teamwork|28
nemophila (flower)|28
black headphones|28
keyring|28
removing eyewear|28|removing glasses|removing sunglasses
turkey (food)|28
iris (flower)|28
cloud hair ornament|28
holding bird|28
lipstick ring|28
zebra print|28
jiaozi|28|gyouza|gyoza|potstickers
clothes on floor|28
white slingshot swimsuit|28
mismatched eyelashes|28
riding animal|28
so moe i'm gonna die!|28
orca hood|28
hugging another's leg|28|hugging another's legs|leg cling
:s|28
tunnel|28
species connection|28
striped belt|28
egg yolk|28|yolk
chocolate on face|28
cocktail shaker|28
diagram|28
slide|28
bell pepper|28
spork|28
cue stick|28|pool cue
painted clothes|28|paint clothes
game screenshot background|28
kebab|28
mukyuu|28
spiked footwear|28
piano print|28
ruyi jingu bang|28|nyoibo|power pole (dragon ball)
implied pantyshot|28
dome|28
shaft look|28
hands on floor|28
ring-con|28
traffic baton|28
short yukata|28
siren (azur lane)|28
horn flower|28
screw in head|28|bolt in head|head bolt|head screw
adjusting leotard|28
huge horns|28
white dog|28
pleated shirt|28
vest lift|28
naizuri|28
red wrist cuffs|28
kamihama university affiliated school uniform|28
baseball helmet|28|batting helmet
mimic chest|28
purple trim|28
inseki|28
extra legs|28
penguin tail|28
swimsuit skirt|28
pose imitation|28|borrowed pose
living hair|28
rhythmic gymnastics|28
wooden bench|28
tuna|28
caramelldansen|28|caramel dansen
confrontation|28
shattered|28
green camisole|28
sitting on animal|28
holocouncil|28
carnation|28
frilled vest|28
orange-framed eyewear|28
black pouch|28
tucked money|28|money hold|money in cleavage|money in clothes|money tuck
just shoes|28
collared leotard|28
inkling (language)|28
captive bead ring|28
pen in pocket|28
boyshort panties|28
racing|28|race
minimap|28
classic lolita|28
implied paizuri|28
kneeless mermaid|28
full mouth|28|mouth full
zipper dress|28
carrot print|28
stick poster|28
licking another's cheek|28|cheek lick|cheek licking|licking cheek
gradient kimono|28
aburaage|28|aburage
beehive hairdo|28
shopping basket|28
smeared lipstick|28
hay|28
v-taper|28
purple hood|28
condom left inside|28
head on table|28
special feeling (meme)|28
figure four sitting|28
training|28
motoyui|28
tiefling|28
triangle-shaped pupils|28
nico nico nii|28
plaid apron|28
artillery|28
walking away|28
electric plug tail|28
white sneakers|28
brown cat|28
frilled shawl|28
covering chest|28
diploma|28
o-ring panties|28
spreading another's pussy|28
alpha signature|28
bike jersey|28|bicycle jersey
sos brigade|28
red sun|28
relaxing|28|relaxed
crosshair|28|crosshairs
madoka runes|28
shorts aside|28
train conductor|28
on crescent|28
knit hat|28
delmogeny uniform|28
boxing|28
gryffindor|28
uneven footwear|28|asymmetrical footwear
sakura empire (emblem)|28
poop|28
white petals|28
grey robe|28
wall-eyed|28
bikini day|28
garland (decoration)|28
chipmunk tail|28
print hairband|28
error message|28
beretta 1301|28
inner senshi|28
polka dot bowtie|28
green serafuku|28
queen|28
yellow cloak|28
hair focus|28
skeletal hand|28
blue nipples|28
tile roof|28
metal gloves|28
scolding|28
kriss vector|28|kriss super v|tdi vector
basketball hoop|28
yellow jumpsuit|28
bite mark on neck|28
pink tulip|28
floating sword|28|floating swords|flying sword
bandaid on shoulder|28
hololive summer 2023 swimsuit|28
tiger i|28|panzer vi tiger i|pzkpfw vi tiger i
cbt|28
steam locomotive|28
pon de ring|28
conch|28
seaplane|28
cymbals|28|cymbal
lemon print|28
animal-themed food|28
multiple anal|28
multiple monitors|28
fingers to mouth|28
double scoop|28
holding pocket watch|28
pinstripe vest|28
bubble bath|28
blue corset|28
hyena boy|28
character mask|28
green collar|28
instrument on back|28
bursting pectorals|28|bursting pecs
holding milk carton|28
vertical-striped bra|28
songover|28
furious|28|enraged|rage
seikan hikou|28
aqua lips|28|aqua lipstick
blue scales|28
hockey mask|28
holding palette|28
charisma break|28
kindergarten|28|preschool
impossible sweater|28
commissioner insert|28
armored skirt|28
fighting game|28
holding pickaxe|28
nameless dagger (fate)|28|nameless dagger
spiked ball and chain|28
despair|28
planted umbrella|28
cd case|28|jewel case
z saber|28
fake video|28
puzzle piece|28
swing set|28
battlefield|28
diamond mouth|28|:<>
censored by text|28|text censor
priestess|28
stone walkway|28
wool|28
crown of thorns|28
penis on head|28
kite|28
holding own wrist|28|grabbing own wrist
green tongue|28
snow on head|28
tenga|28
black pasties|28
heater|28
juxtaposition|28
nuzzle|28|nuzzling
staff of selection (fate)|28
mazda|28
long hoodie|28|hoodie dress
pitchfork|28
iv stand|28
snowboard|28
pegasus wings|28
sports festival|28
deep wound|28|wound
gerudo set (zelda)|28|gerudo link
orange wings|28
canopy (aircraft)|28|canopy
paw print soles|28
hume|28
skull hat ornament|28
crocodile|28
camping|28
mascot costume|28
red jumpsuit|28
roman clothes|28
bakery|28
spiked armor|28
paradeus|28
green suit|28
prince|28
tied to chair|28
purple arm warmers|28
strong zero|28
shaped pubic hair|28
crumpled paper|28
canal|28
sleeping bag|28
waraji|28
print pajamas|28
tank helmet|28
holding lightsaber|28
fiery background|28|burning background|/fierybg|fire background|/firebg|flame background
single blush sticker|28
orca girl|28
pokemon tail|28
coral reef|28
bad arm|28
spiked belt|28
butterflyfish|28
swan|28
sugoi dekai|28
collar grab|28
dolphin hair ornament|28
wrist belt|28|belt bracelet
apologizing|28|apology
anya's heh face (meme)|28
grease (mechanical)|28
nori (seaweed)|28
dirt road|28
padded jacket|28
ballistic shield|28
tendril|28
summer pockets school uniform|28
american flag shirt|28
tree horns|28
bed frame|28
super saiyan 2|28
sail|28
angel's 24 uniform (blue archive)|28
brown hakama|28
ukiyo-e|28|ukiyo e|ukiyoe
smelling flower|28
squat toilet|28
accidental pervert|28|lucky pervert
orange planet uniform|28
green overalls|28
aircraft carrier|28
phone booth|28|phonebooth|telephone booth
board eraser|28|chalkboard eraser|classroom eraser
cracking knuckles|28
holding barcode scanner|28|holding scanner
pansy|28
kibina high school uniform|28
seishou music academy uniform|28
pink sarong|28
shell earrings|28|seashell earring|seashell earrings
hip armor|28
critter pick (honkai: star rail)|28
zentradi|28
kantele|28
gradient nails|28|gradient fingernails
yuyushiki's school uniform|28
big head|28
beam cannon|28
hirschgeweih antennas|28
character-themed food|28|character food|character-shaped food
hands on another's stomach|28
starfighter|28
liquid halo|28
single elbow pad|28
spurs|28
side-seamed legwear|28
arms around back|28
onigiri print|28
severed arm|28
grey pubic hair|28
peeling|28
holding racket|28
pokemon on lap|28
underground|28
wooden spoon|28
blueberry academy school uniform|28
grey overalls|28
eotech|28
dragonslayer (sword)|28
aqua scrunchie|28
boomerang|28
yellow bandana|28
holding flashlight|28
boxing ring|28
masquerade mask|28
crater|28
historical connection|28
scar on tail|28
lighting cigarette|28
gendou pose|28
spoken x|28
ribbon-trimmed shirt|28
w over eye|28
himeya company uniform|28
tall hair|28
royal robe|28
bikini top pull|28
herensuge girls academy school uniform|28
too many frills|28
cut-in|27
sliding|27
black sarong|27
wireless earphones|27
field of blades|27
half note|27|minim
saxophone|27
boombox|27
low-cut|27
flower on chest|27
brown bodysuit|27
sucking male nipple|27|sucking nipples (male)
peril|27
is that so|27|so-nanoka
tsab air military uniform|27
undersuit|27
email address|27
meteor|27
violence|27
flower basket|27
carrying overhead|27
food-themed creature|27|food animal
lavender (flower)|27
spiked anklet|27
thick leg hair|27
saturn (planet)|27
cum on back|27
oil lamp|27|magic lamp
round border|27|circular border
pussy cutout|27
holding own leg|27
razor|27
heart wand|27
suspenders pull|27
loose thighhigh|27
ice cream cup|27
clam|27|clams
;<|27
melon soda|27
in bowl|27
stirring|27
en pointe|27
faceplant|27
skateboarding|27
liquor|27
penetration gesture|27
print apron|27
target|27
frilled bikini top|27
metal baseball bat|27
green sports bra|27
dinosaur costume|27
unworn legwear|27|legwear removed
plus sign|27
adjusting another's clothes|27
flower hairpin|27
ofuda between fingers|27
cooperative handjob|27|multiple handjob
girly boy|27
tako-san wiener|27|octopus wiener
colored condom|27
short braid|27
tied sleeves|27
ear cleaning|27
furisode sleeves|27
nunchaku|27|nunchuks
human furniture|27
torn sweater|27|ripped sweater
shitty admiral (phrase)|27|shitty admiral
404 (girls' frontline)|27|404 (girls frontline)
head on arm|27
spiked helmet|27
invisible floor|27
kazamatsuri institute high school uniform|27
bleeding from forehead|27
bouncing penis|27
gelatin|27|jello
floating hair ornament|27
floral print bikini|27
moth wings|27
nami junior high school uniform|27
wrestling mask|27
pastry box|27|cake box|doughnut box
underworld (ornament)|27
sacabambaspis|27
toasting (gesture)|27|cheers (gesture)|toast (gesture)
at gunpoint|27|gunpoint
revealing layer|27|revealing cutout
bikini around one leg|27
virgin|27|defloration|implied virgin
radar|27
multicolored pants|27
uppercut|27
super star (mario)|27|power star (mario)|starman (mario)
penis on stomach|27
starry sky background|27
surprised arms|27
cleft chin|27
holding handkerchief|27
object in clothes|27
medicine|27
clow card|27|clow cards
barding|27|horse armor
alternate shiny pokemon|27
green pubic hair|27
pinecone|27
layered gloves|27
giraffe ears|27
mousepad (medium)|27
leopard boy|27
flower over mouth|27
undone bra|27
holding cigar|27
tyrannosaurus rex|27|t-rex
fading border|27|fading borders
rock paper scissors|27|jankenpon
poketch|27
banchou|27
kupaa|27
energy barrier|27|force field
drawn wings|27
multicolored sky|27
holding duster|27
nipple penetration|27|nipple fuck
fire extinguisher|27
orchid|27
heavy machine gun|27
iron blood (emblem)|27
holding pumpkin|27|holding jack-o'-lantern
paperclip|27|paper clip
on innertube|27
tailjob|27
pravda (emblem)|27
headlock|27
unworn crown|27|crown removed
side-tie dress|27
aquiline nose|27
alternate height|27
hannya|27
entrance|27
longcat (meme)|27|longcat
neck grab|27
tank shell|27
gradient jacket|27
underwear writing|27
wolf paws|27
arm shield|27
firefighter|27|fireman
eurasian tree sparrow|27
against fence|27
extra penises|27|multi cock
ponytail with braided base|27
choshanland plushy (arknights)|27
holding petal|27
body pillow|27
happy facial|27
rpg (weapon)|27|rpg
pankou|27|chinese knot button|frog button
grey hakama|27
knitting|27
noren|27
pinky swear|27|pinky promise
hestia (danmachi) (cosplay)|27|hestia (dungeon) (cosplay)
hand milking|27
balding|27
victorian maid|27
taiko drum|27
dj|27
viewer on leash|27|pov leashed
vomit|27|puke
spraying|27
pony (animal)|27|pony
lobster|27
bone print|27
tennis court|27
pikachu (cosplay)|27
skirt caught on object|27
drawing on another's face|27|face painting|writing on another's face
tupet|27|chuupetto
arm out of sleeve|27|arm in one sleeve
unworn gag|27|gag removed
fishing hook|27
blue eyeliner|27
gigantic penis|27
head between thighs|27
purple camisole|27
lunchbox|27|lunch box
sailor moon (cosplay)|27
waist hug|27
arm pillow|27
hand hair|27|hairy hands
brown-tinted eyewear|27
stuffed whale|27
aqua pantyhose|27
picking up|27
sleeveless duster|27
pointing melee weapon|27|pointing weapon
feather dress|27
falling flower|27
sexual harassment|27
no symbol|27|no sign
dou|27
reverse nursing handjob|27
camouflage bikini|27
naked paint|27
gunpla|27
grass root youkai network|27
white sleeve cuffs|27
peeking through fingers|27
bound thighs|27
purple corset|27
fujoshi|27
asymmetrical armor|27
paper on head|27
coffee maker|27|coffee maker (object)
anna miller|27
milkshake|27
hooded shirt|27|hooded blouse
sketch background|27|unfinished background
flower bed|27
animal sexualization|27
myrtenaster|27
pussy juice on fingers|27
rubber band|27
purple armband|27
text in eyes|27
glowing petals|27
number pun|27
giraffe|27
evil eyes|27
biplane|27
battery|27|batteries
on boat|27
millennium puzzle|27
core|27|slime core
undone neckerchief|27
getabako|27|shoe locker|shoe lockers
uu~|27
nesoberi|27
nihongami|27
listen!!|27
nigirizushi|27
yen sign|27|yen symbol
prostate milking|27|female fingers in male anus|prostate massage
ribbon between breasts|27
pliers|27
clothes in front|27
single bare arm|27
lum (cosplay)|27
boom barrier|27
alcohol carton|27|beer carton|sake carton|wine carton
dolphin girl|27
unworn slippers|27|slippers removed
apple slice|27
face grab|27
spiked jacket|27
cycling uniform|27
red blindfold|27
saber (fate) (cosplay)|27
mayonnaise|27
mismatched wings|27
naked chocolate|27|nude chocolate
oden|27
horrified|27|horror (expression)
battle damage|27
finger tattoo|27
treasure|27
pink diamond 765 (idolmaster)|27|pink diamond 765
funnels (gundam)|27|funnels
for adoption|27
autofacial|27|self facial
bell-bottoms|27|bellbottoms|flare pants|flares (pants)|wide-leg pants
one arm handstand|27|single handstand|standing on one hand
whale hat|27
bikini tug|27
wrapped up|27
breast zipper|27
pixel heart|27
shot glass|27
transparent border|27
female ejaculation through clothes|27|female ejaculation through clothing
monocle chain|27
hololive dance practice uniform|27
snow leopard girl|27
spots|27
earphones removed|27
hot air balloon|27
ant|27|ants
tsuki ni kawatte oshioki yo|27|in the name of the moon
detached pants|27
kansaiben|27
rice cooker|27
latex boots|27
drawing (action)|27
dildo under panties|27
tour guide|27
whale tail (clothing)|27|whale tail
tank turret|27
yellow armor|27
salt shaker|27
unworn swimsuit|27|swimsuit removed
oran berry|27
gunbuster pose|27|gainax pose
tote bag|27
black sleeve cuffs|27
frilled sash|27
pill hair ornament|27
paw hair ornament|27
incoming drink|27
black butterfly|27
fish skeleton|27
sleeve rolled up|27
rose bush|27
kindergarten bag|27
ocarina|27
ass hair|27|hairy ass
thigh straddling|27|thigh straddle
postbox (outgoing mail)|27|mail collection box|postbox
holding pointer|27
dragon bubble (arknights)|27
heart eyepatch|27
long mustache|27
brand of the exalt|27
spiked penis|27|barbed penis|studded penis
hamburger steak|27
traffic mirror|27
national shin ooshima school uniform|27
hakuo school uniform|27
bnw (umamusume)|27
taking shelter|27
fingering from behind|27
sitting on head|27|head sitting
handrail|27
flower trim|27
hyakkaou academy school uniform|27|hyakkaou academy uniform
bulge to ass|27|bulge on ass
ghost print|27
mistletoe|27
serasuku|27
yellow lips|27|yellow lipstick
print leotard|27
testicle peek|27
bursting ass|27
precum string|27|precum trail
billiard ball|27|cue ball|pool ball|snooker ball
pleated sleeves|27
buttjob over clothes|27
planetary ring|27
chun-li (cosplay)|27
kikkoumon|27
two-tone horns|27
thumb sucking|27|sucking thumb|thumbsucking
holding butterfly net|27
nudist beach uniform|27
tokiwadai school gym uniform|27
advanced nurturing high school uniform|27
m16a1|27
water slide|27
achiga school uniform|27
female orc|27|orc female
kayari buta|27|katori buta
single drill|27
food on clothes|27
akemi homura (cosplay)|27
black straps|27
chocolate cornet|27
canister|27
headwear with attached mittens|27
hat pin|27
jackal boy|27
cirno day|27
see-through shawl|27
purple outline|27
tiger cub|27
staff of homa (genshin impact)|27
foregrip|27
blood spray|27
sweeping|27
marionette|27
in orbit|27|orbit
crustacean|27
angelfish|27
tasting|27
gate of babylon (fate)|27|gate of babylon|gates of babylon
pink innertube|27
cave interior|27
unworn cape|27|cape removed
untied bikini top|27
hand on own penis|27
translucent hair|27|transparent hair
disco ball|27
tokyo big sight|27
mother's day|27
undone sarashi|27
slouching|27
throat bulge|27
plaid trim|27
elbow sleeve|27
single earphone removed|27
forward facing horns|27
stuffed fish|27
delivery|27
purple suit|27
euphonium|27
orange bandana|27
orange eyeshadow|27
cat choker|27
cornrows|27
broken wall|27
horns pose|27|finger horns|horn pose
queen (playing card)|27
stuffed sheep|27
turntable|27
dress ribbon|27
ips cells|27|science babies
watermark grid|27
finger counting|27|finger number
witch's labyrinth|27
art shift|27
ipad|27
ishikei (style)|27
ice crystal|27
three quarter profile|27
grate|27
tanghulu|27
ribbon-trimmed bra|27
pegging|27
skull belt|27
mexico|27|mexican
imperial japanese navy|27
string of light bulbs|27
cheesecake|27
snapping fingers|27
puzzle|27
market|27|marketplace
yoga|27
starting block|27
multicolored shorts|27
aqua pupils|27
collared shrug|27
shamisen|27|shamisen (instrument)
glove in mouth|27
socks over pantyhose|27
v legs|27
leg cutout|27
holding bass guitar|27
roller coaster|27
mudra|27
harbor|27|harbour
sheikah slate|27
yellow teeth|27
yaranaika|27
cupping glass|27
ammunition box|27|ammo box|box magazine
rito|27
food-themed background|27|food themed background
garlean|27
breasts day|27|oppai day
collar tug|27|collar pull
gradient sleeves|27
kung fu|27
noctchill (idolmaster)|27
sledgehammer|27
bloomers pull|27|bloomer pull
fake claws|27
stuffing|27
bishie sparkle|27|shoujo bubble
holding star|27
underlighting|27
shibari under clothes|27
genre connection|27
horn (instrument)|27
empty picture frame|27
tentacle grab|27
panties around ankles|27
after battle|27
purple sweater vest|27
submission hold|27
engine|27
naked necktie|27
poker|27
historical event|27
star trail|27|star trailing|star trails
navel focus|27
italy|27
two-tone sleeves|27
open pajamas|27
seiren academy school uniform|27
happy anniversary|27
youtube logo|27
okamoto condoms|27|0.01 condom
bikini in mouth|27
resting|27
loose bikini|27
kimi to semi blue (idolmaster)|27
deal with it (meme)|27|deal with it
holding cloth|27
source quote|27
eagle union (emblem)|27
x-ray vision|27
yellow pajamas|27
shaved head|27
caterpillar|27
pointing to the side|27
latin text|27|latin
scrape|27
torn kimono|27|ripped kimono|torn yukata
crack of light|27
blunt sidelocks|27
glove cutout|27|cutout gloves
ooarai naval school uniform|27
beaver ears|27
dynamite|27
moriya's iron rings|27|moriya's iron ring|moriyas iron ring|moriyas iron rings|moriya's ring|moriya's rings
wooden lantern|27
knitting needle|27|knitting needles
double anal|27|double anal penetration
shiny footwear|27
alpaca tail|27
stargazing|27
breast awe|27
looking at flowers|27
aqua horns|27
subway|27
tickle torture|27
sailboat|27
chastity belt|27
fender jazz bass|27|jazz bass|j-bass
supermarket|27
relay baton|27
mismatched horns|27
bed invitation|27
nendoroid|27
white blindfold|27
hotel room|27
lunatic gun|27
open jumpsuit|27
ass smack|27
blood halo|27
holding bone|27
glass writing|27|window writing
pomegranate|27
heattech leotard|27|turtleneck leotard
slug girl|27
kidnapping|27
goose|27
mismatched animal ear colors|27
precum through clothes|27
parachute|27
door handle|27
pink babydoll|27
fold-over gloves|27
ankle wings|27|foot wings
mortar (bowl)|27|mortar
anachronism|27
double-blade|27|two-bladed sword
empty pool|27
kunreishiki|27
husband and husband|27
implied incest|27
outstretched legs|27
daffodil|27|daffodils|narcissus (flower)
samurai jacket (cyberpunk)|27
shampoo|27
d;|27
cleavage reach|27
knocking|27
hibiscus print|27
tsukumihara academy uniform (fate/extra ccc)|27
bunny slippers|27
adjusting bra|27
wetland|27|marsh|swamp
bandana around arm|27
posing|27
adjusting another's hair|27
purple feathers|27
star balloon|27
tiger paws|27
fisting|27
sombrero|27
holding cape|27
crinoline|27
imminent gangbang|27
paint tube|27
catfight|27|cat fight
ring box|27
hands on own knee|27
orange sash|27
holding orb|27
factory|27
flood|27
school swimsuit flap|27|sukumizu flap
panda girl|27
clitoris ring|27
basin|27
france|27
cannibalism|27
watering|27
x navel|27
shoulder grab|27
o-ring collar|27
kouyouen academy school uniform|27|kouyouen academy uniform
holding cookie|27
omamori|27
scientist|27
pinky ring|27
aqua choker|27
holding sponge|27
craft essence (fate)|27|craft essence
googly eyes|27
facing back|27
borrowed hairstyle|27
yamabuki high school uniform|27|yamabuki school uniform
foot on head|27
force-feeding|27|force feeding|forcefeeding
red sarong|27
sound effects only|27
shaped lollipop|27
head hug|27|hugging another's head
holding pendulum|27
coffee beans|27
giraffe horns|27
railgun|27|railgun (weapon)
marble (toy)|27|marble|marbles
hand on own foot|27
numbered panels|27
belt bag|27
standing missionary|27
footwear focus|27
rearing|27|on hind legs
ornate armor|27
push-ups|27|press-ups
green butterfly|27
sign around neck|27
ice skating|27
spiked gauntlets|27
gold circlet|27
penis ribbon|27
scissorhold|27|headscissors
bust chart|27|boob chart|breast chart|breast comparison|chichikurabe
frilled garter|27
chaos (warhammer)|27
archery shooting glove|27
crystal sword|27|ice sword
throwing needles|27
ikayaki|27
chibikemo|27
food between breasts|27
bike shorts pull|27
grey armor|27
stiff tail|27
sakura mochi|27|sakuramochi
holding string|27
breast mousepad|27
foot pussy|27
orange cardigan|27
hand under swimsuit|27|hand in swimsuit
autoarousal|27
...!|27
stuffed lion|27
hotpot|27
charging forward|27
pink headphones|27
exhaust|27
store clerk|27
single bang|27
in bag|27|loli in a bag
eye symbol|27
wooden door|27
low side ponytail|27
machete|27
playing card theme|27
overhead line|27
sword writing|27
air mattress|27
yellow collar|27
farm|27
red tulip|27
begging|27
folding screen|27|japanese movable partition
draenei|27
yellow overalls|27
blue stripes|27
cassette player|27
pinstripe skirt|27
air jordan|27
frankenstein's monster (cosplay)|27
ghost girl|27
see-through curtains|27|transparent curtains
eye tattoo|27
hemokinesis|27|blood magic|blood manipulation
patterned legwear|27
pink eyeliner|27
sunken cheeks|27
oxygen tank|27
very long ears|27
bandana over mouth|27
chain belt|27
camera phone|27
holding grenade|27
changing clothes|27
emotional engine - full drive|27
master spark|27
gift wrapping|27
jade (gemstone)|27
water balloon|27
concealed weapon|27|hidden blade
dilated pupils|27
extended downblouse|27
muscular uke|27
standing cunnilingus|27
coronavirus pandemic|27|covid-19 pandemic
rejection|27
linked collar|27
inflatable orca|27
ribbon-trimmed bikini|27
snapchat|27
cuddling handjob|27
brick road|27
plaid sleeves|27
aqua wings|27
sword of the creator|27
paint roller|27
fainting|27
shout lines|27
archaic set (zelda)|27
black hanfu|27
? block|27
view between legs|27
power-up|27|power up|powerup
parking lot|27
griffin|27|gryphon
shochuumimai|27
stick figure|27
reien girl's academy school uniform|27|reien girl's academy uniform
heart hat ornament|27
stepping|27
frustrated|27
handlebar|27
shoulder patch|27
unlimited blade works (fate)|27|unlimited blade works
backpack basket|27
compact (cosmetics)|27
holding magazine|27
wave print|27
tongue grab|27
mahora academy middle school uniform|27
recursion|27|droste effect
pc-98 (style)|27|pc98|pc98 (style)
green buruma|27
no male underwear|27|no briefs|no underwear|no underwear (male)
myon (phrase)|27
hugging another's tail|27
green umbrella|27
red car|27
evolution|27
love hotel|27
no cape|27|no capelet|no cloak
holding mace|27
suplex|27
symmetrical hand pose|27
naked suspenders|27|nude suspenders
gunpod|27
sweater around neck|27
knights of blood uniform (sao)|27
king (playing card)|27
sig 556|27|sig sauer 556
heart halo|27
dx|27
dew drop|27|dew|dewdrop|dew drops|dewdrops
holding hair brush|27
string around finger|27
creature focus|27
mystic eyes of death perception|27
fur capelet|27
orange trim|27
pebble|27
matches|27|match|matchstick
canned food|27
dragon claw|27
hands on another's neck|27
miso soup|27
jackal tail|27
cutlass|27|cutlass (sword)
arena (company)|27
prolapse|27
purple sports bra|27
milking handjob|27
spool|27
mauser c96|27
casino card table|27
dead animal|27|carcass
red male swimwear|27
print bodysuit|27
hair around ear|27
team aqua|27
yen|27
sculpture|27
saigyouji yuyuko's fan design|27|charisma fan|charismatic fan|yuyuko's fan design|yuyuko's fan pattern
pink pubic hair|27
ayanami rei (cosplay)|27
carriage|27
torn sleeve|27
sleeveless leotard|27
flamingo|27
flail|27
2004|27
tassel choker|27
exposed muscle|27
sheriff badge|27
zouni soup|27|ozoni soup|zoni soup
locket|27
canyon|27
grief seed|27
checkered haori|27
space cat (meme)|27
afro puffs|27|space puffs
nest|27
back cover|27
snake girl|27
fist in hand|27
holding crown|27
criss-cross back-straps|27
on food|27
flight attendant|27|air hostess
male-female symbol|27
vertical comic|27
black shawl|27
smock|27
escalator|27
mochitsuki|27|mochi pounding
manhole cover|27
finger to eye|27
fujiko f fujio (style)|27
kourindou|27
arm scrunchie|27
brown tank top|27
on stairs|27
dog costume|27
utensil|27
pool table|27|billiards table|snooker table
fender telecaster|27|telecaster
jinbei (clothes)|27
cum on armpits|27
lovestruck|27
tossing|27|toss
blood on neck|27
penis piercing|27
between labia|27
konpeitou|27|konpeito
holding clothes hanger|27
artist self-reference|27
cathedral|27
hanged|27
shirt slip|27
praying mantis|27
four of a kind (touhou)|27
ox horns|27
putting on footwear|27|putting on boots|putting on shoes
chestnut|27|chestnuts
jewel butt plug|27
convenient skirt|27|magic skirt|teppeki skirt
stuffed octopus|27
holding calligraphy brush|27
grey lips|27|grey lipstick
prisoner|27
arisaka|27|type 30 rifle|type 38 carbine|type 38 rifle|type 44 carbine|type 99 short rifle
brown halo|27
standing on object|27
strawberry parfait|27
hand on another's crotch|27
ace of diamonds|27
zanshomimai|27
jelly bean|27|jellybean|jelly beans|jellybeans
bazooka (gundam)|27
mystical high collar|27
ship's wheel|27
backless shirt|27
pilot helmet|27
quintuplets|27
cub|27
tactical surface fighter|27
amazon warrior|27|amazon|amazons
profile picture|27|avatar icon
gaiters|27
well|27
food theft|27|stealing food
thigh bow|27
looking at self|27
mini dragon|27
power bottom|27
hane (hanetsuki)|27
no|27
mushroom on head|27
paw stick|27|bear paw hammer
lace legwear|27
calvin klein|27
double strap slip|27
grabbing own thigh|27
green male underwear|27|green underwear (male)
recursive genderswap|27
tea party (blue archive)|27
ayaya~|27
falcon|27
sweater guard|27
lace-trimmed bikini|27
oversized flower|27|oversized flowers
roegadyn|27
hot chocolate|27|hot cocoa
snake tattoo|27
pyramid (geometry)|27
purple sarong|27
push-button|27|momentary switch|pushbutton
rectangular pupils|27
yellow innertube|27
red panda|27
cold pack|27|cooling pad
yamaku high school uniform|27
rivalry|27
foodification|27
kanoko (pattern)|27
apple pie|27
flipped bangs|27
glowing lines|27
kuromorimine (emblem)|27
asteroid|27
ama usa an uniform|27
sweater tug|27
person between breasts|27
animal skeleton|27
splatter background|27
trinity general school logo|27
figure skating|27
sun print|27
cunnilingus through clothes|27
hoto cocoa's school uniform|27
bead anklet|27
komainu|27
black tea|27
lantern festival|27
aqua-framed eyewear|27
h&k mp5|27|mp5
pickelhaube|27
camera flash|27
bakeneko|27
red panda tail|27
poster parody|27
source quote parody|27
cupless bikini|27
male swimwear challenge|27
biting clothes|27
foreskin pull|27|foreskin retraction
spiked gloves|27
shirt partially removed|27
wrestler|27
folded twintails|27
penis out of frame|27
cowgirl (western)|27
breast contest|27
aqua one-piece swimsuit|27|aqua swimsuit
aqua sweater|27
two-tone tail|27
lizardman|27
grasslands|27
taker pov|27
eye of senri|27
putting on gloves|27
salt middle school uniform|27
axolotl|27
zipper leotard|27
rose background|27
mons pubis|27
bouncing testicles|26
rouman academy school uniform|26|rouman academy uniform
split crop|26
kazekoshi school uniform|26
h&k g11|26|g11
car seat|26
forget-me-not (flower)|26
dyed ahoge|26
knee blush|26
laurels|26
flying nimbus|26|kintoun
torso flash|26
fur (clothing)|26
tachi (weapon)|26
holding headphones|26
togruta|26
avalon (fate)|26|avalon (fate/stay night)
transformation brooch (sailor moon)|26
night elf (warcraft)|26|night elf
tight top|26
foaming at the mouth|26
sky focus|26
half-harpy|26
flower hairband|26
lowleg pantyhose|26
juuban middle school uniform|26
on pillow|26
orange outline|26
floating head|26
followers favorite challenge|26
mini flag|26
originium (arknights)|26
open bag|26|open backpack
six fanarts challenge|26
computer tower|26
orange lips|26|orange lipstick
mogyutto "love" de sekkin chuu!|26
detonator|26
feather duster|26
toy hammer|26|piko piko hammer|squeaky mallet
thompson submachine gun|26|tommy gun
sakae general school uniform|26
alpaca|26
breasts on tray|26
organization xiii|26
lydian academy school uniform|26|lydian academy uniform
christmas sweater|26
flaming skull|26|burning skull
mint chocolate|26|chocolate mint|chocolate mint ice cream|mint chocolate chip
baking sheet|26|baking tray|cookie sheet|sheet pan
barista|26
waiting|26
slytherin|26
fruit tree|26
headwear switch|26|hat switch
vintage microphone|26
orange capelet|26
ludvico private girls' academy school uniform|26
faceoff|26
blue tube top|26
pgm hecate ii|26
grandfather and grandson|26
fluff|26
cracked screen|26
koi dance|26
spiked knuckles|26
toddler|26
matoi ryuuko (cosplay)|26
holding coat|26
hat tug|26
human stacking|26
running bond|26
detached arm|26|detached arms
box truck|26
band shirt|26
grey collar|26
cum on chest|26
corn dog|26|corndog
yellow tulip|26
fellatio under mask|26|fellatio under veil
in bottle|26|girl in a bottle
sports utility vehicle|26|suv
clothed after sex|26
removing bra|26|unfastening bra
orange bag|26|orange backpack
stage connection|26
song of broken pines (genshin impact)|26
snowball fight|26
sitting on tree stump|26
toque blanche|26
hand blush|26
frilled footwear|26
sore wa bokutachi no kiseki|26
otaku room|26|otakuroom
academic test|26|examination paper|school test|test
harpoon|26
ak-12|26
lofter username|26
pleated shorts|26
brown overalls|26
suspenders gap|26
credit card|26
heterochromatic eyewear|26
crossed wrists|26
epiphyllum|26
headbutt|26
armored vehicle|26
fake beard|26
bonyari high school uniform|26
weasel|26|stoat
china|26
great ball|26|super ball
airplane interior|26
holding pastry bag|26
arrow print|26
open box|26
baby carry|26
clam shell|26
lemon hair ornament|26
fish in mouth|26
werewolf costume|26
indian|26
person and animalization|26
expressive tail|26
breathing|26
star of life|26
salmon|26
weight gain|26
single mechanical leg|26|mechanical leg|single robot leg
crossed belts|26
polka dot camisole|26
angel (evangelion)|26
adjusting goggles|26
osmanthus|26
camouflage skirt|26
electrodes|26|electrode (object)
multicolored buttons|26
ostrich|26
crime prevention buzzer threat|26
summoning|26
holding earphones|26|holding earphone
bell earrings|26|bell earring
truss|26
shoshinsha mark|26|beginner driver mark|new driver mark|wakaba mark
aqua cape|26
plaid shawl|26
shroud of magdalene|26
oxfords|26
forced|26
arm scarf|26
heart antenna hair|26
cat o' nine tails|26|cat o nine tails
celestial being uniform|26
pig tail|26
dog hood|26
draw this in your style challenge|26
mario (cosplay)|26
threat|26
gold headwear|26
spiked headband|26
butterfly on head|26
komainu boy|26
ofuda on pussy|26
marching band|26
comic sans|26
imminent bite|26
no entry sign|26
clover (flower)|26
electrocution|26
shorts under shorts|26
yellow moon|26
labia piercing|26|pierced labia
contortion|26
dr pepper|26|dr. pepper
white rope|26
binder|26
yakuza|26
pelvic curtain aside|26
hand on own wrist|26
naked robe|26
blue bandeau|26
full stomach|26|stuffed stomach
symphogear pendant|26
icon (computing)|26|icon|icons
grandfather clock|26
cashier|26
holding ring|26
eel hat|26
flesh|26
easy chair|26
cinderella girls card parody|26
inflatable dolphin|26|inflatabledolphin
bikini top aside|26
suspenders hanging|26
industrial|26
watermelon print|26
oiran|26
banana boat|26
stage curtains|26
bite mark on shoulder|26
dildo under clothes|26
chaise longue|26
face to pecs|26
harpy boy|26
thumbprint cookie|26|jam cookie
cross halo|26|cruciform halo
coco's|26
power suit (metroid)|26
vertical-striped gloves|26
hand on weapon|26
fuurinkan high school uniform|26|furinkan high school uniform
kamehameha (dragon ball)|26|kamehameha
crosshair pupils|26
unworn kimono|26|kimono removed
black claws|26
petrification|26
cocktail umbrella|26|drink umbrella
ass peek|26
aunt and nephew|26
top pull|26
oogai daiichi middle school uniform|26
jinbaori|26
bunk bed|26
chao (sonic)|26
mitarashi dango|26
table tennis|26|ping-pong|ping pong
panda hair ornament|26
double halo|26
u.a. gym uniform|26
cuntboy|26
nightmare|26
foodgasm|26
cutie mark|26
grabbing another's twintails|26
bear paws|26
concentrating|26
loading screen|26
nopon|26
ogre|26
h&k mp7|26|mp7
cassette tape|26
koala|26
cross-laced corset|26
good meat day|26
rainbow eyes|26
midnight bliss|26
ox ears|26
ribbon-trimmed panties|26
exit sign|26
knights of the round table (fate)|26
panties around one ankle|26
star-shaped pillow|26|star pillow
orange butterfly|26
tentacle in mouth|26
tohmi higashi high school uniform|26
black mouth|26
studio microphone|26
elbows on knees|26
dog paws|26
ribbed panties|26
fox hat|26
verone gakuin school uniform|26
fakemon|26
sea slug girl|26
yoga mat|26
lace-trimmed apron|26
ice cream spoon|26
rectangular earrings|26
kodomo no hi|26
holding wallet|26
self breast sucking|26
harisen|26
stasis tank|26|cloning tank|cloning vat|lab vat|stasis tube
cutoff jeans|26
decorations|26
crotch kick|26|groin kick
argyle dress|26
celebration|26
garnish|26
alternate footwear|26
upright restraints|26
big dipper|26|ursa major
photobomb|26
stealth masturbation|26|hidden masturbation
black bandages|26
lit fuse|26
ninjatou|26
front zipper|26
tankard|26
block (object)|26|block
christian louboutin (brand)|26|louboutin (shoes)
lace-trimmed garter belt|26
putting on jewelry|26
silver footwear|26
silhouette demon|26
vine print|26
padded coat|26
swimsuit lift|26
tenugui|26
disappointed|26
v-bangs|26
hands on another's shoulder|26
striped suit|26
tropical|26
gauge|26
jizou|26
daijoubu? oppai momu? (meme)|26|daijoubu? oppai momu?
mouse boy|26
shinkon santaku|26|bath dinner or me|dinner bath or me|soretomo
panda costume|26
bandages over eyes|26|bandaged eyes
pages|26
gear fifth|26
nabe|26
lace collar|26
salmonid|26
rectangle|26
koban (gold)|26
shuriken hair ornament|26
alter servant|26
grenade hair ornament|26
wiggling toes|26
shield module|26|prosthetic shield|shield arm
melusine (genshin impact)|26
celtic knot|26
spire|26
prosthetic hand|26
mygo!!!!! (bang dream!)|26
initial|26
stinger|26
nontraditional school swimsuit|26
eye pop|26
overexposure|26
robotic vacuum cleaner|26|roomba
book holster|26
pie slice|26|slice of pie
jedi|26
multicolored capelet|26
purple brooch|26
covered pussy|26
deer boy|26
cuffs-to-collar|26
dishes|26
bible (object)|26|bible
after-school sweets club (blue archive)|26
flower eyepatch|26
knee guards|26
wing piercing|26
unworn pantyhose|26|pantyhose removed
cupping hand|26
too many sex toys|26
ground shatter|26
new generations (idolmaster)|26|new generations
ability card (touhou)|26
distorted halo|26
tamaranean|26
standing on person|26
pig girl|26
tokyo tower|26
shaving|26
team magma uniform|26
piglet|26
bmw|26
masamune (ff7)|26|masamune (ffvii)
vs|26|versus
see-through raincoat|26|transparent raincoat
buddhist nun|26
gradient gloves|26
eyeball hair ornament|26
multiple cats|26
holding chalk|26
white car|26
clothed bath|26|bathing with clothes on|clothed shower|showering with clothes on
hyena tail|26
penguin logistics logo|26
red sweater vest|26
character cutout|26
pink mask|26
stack|26
komatsuzaki rui (style)|26
chain around arm|26
frutiger aero|26
turning around|26
torn bra|26
skirt rolled up|26|rolled up skirt
vegetation|26
arm wrestling|26|arm-wrestling
male underwear aside|26|boxers aside|briefs aside|underwear aside (male)
clothes on and off|26|clothes on/clothes off
hololive fantasy|26
shower curtain|26
plant focus|26
portable stove|26
anemo symbol (genshin impact)|26
pac-man eyes|26|pacman eyes
lion dance|26
giggling|26|giggle
red hanfu|26
color coordination|26
landing|26
grey rose|26|gray rose
tarutaru|26
reverse netorare|26
rhinoceros beetle|26
workout clothes|26
hazmat suit|26|biohazard suit|hazard suit
kuoh academy school uniform|26
buckler|26
yellow tongue|26
sharp sign|26
polka dot hairband|26
spoken flying sweatdrops|26
braided twintails|26
;t|26
yellow petals|26
gear hair ornament|26
punching bag|26
gyate gyate|26|ohayou (meme)
meltrandi|26
arm over shoulder|26
sunflower print|26
mattress|26
holding tanzaku|26
tsab executive military uniform|26
light switch|26
gold collar|26
wolf hood|26
black bikesuit|26
jester costume|26
playstation vita|26|ps vita|psvita
scar on breasts|26
hair floating upwards|26
star censor|26
mechanical spine|26|mechanical backbone
yamato (sword)|26
teardrop-framed glasses|26
panties on penis|26|pantyjob|panty on penis
large bulge|26
striped leggings|26
square print|26
spiked boots|26
roulette table|26
cherry earrings|26|cherry earring
conductor|26
soba|26
sashimi|26
display case|26
cotton swab|26|cotton bud|q-tip
pokemon on arm|26
gerbera|26
florence nightingale (trick or treatment) (fate) (cosplay)|26
fruit tart|26
pill bottle|26
peacock|26
victory pose|26
rabbit platoon (blue archive)|26
arm across chest|26
bald girl|26
satyr|26
head on ass|26|ass pillow|buttsnuggle|head on butt
power item (touhou)|26
reverse footjob|26
capybara|26
chikuwa|26
pipa (instrument)|26
pinwheel hair ornament|26
king|26
bucket on head|26
pajamas pull|26
tomoe mami (cosplay)|26
bucket of water|26
kidnapped|26
pretzel|26
string pull|26
postage stamp|26
foot on another's face|26|foot in another's face|foot on face|foot smother
cherry tree|26
pitching|26
hyena girl|26
red light|26
notes|26
green sarong|26
armillary sphere|26
spiked mace|26|morning star (weapon)
birthday sash|26|honjitsu no shuyaku
meslamtaea (weapon)|26
ribbon-trimmed gloves|26
living doll uniform|26
single vambrace|26
cleats|26
lemonade|26
dandelion seed|26
droopy ears|26
frontal wedgie|26
chinese bellflower|26
unofficial precure costume|26
coughing|26|cough
bubble pipe|26
hardboiled egg|26|hard-boiled egg
purple tunic|26
great pyrenees|26
wet pantyhose|26
plank|26
weeds|26
patting|26
ben-day dots|26
heart-shaped pubic hair|26
ace of clubs|26
gold osmanthus|26
satellite|26
multiple hat bows|26
grabbing another's hand|26
hair over mouth|26
white headphones|26
kiss day|26
selene girls school uniform|26
plaid capelet|26
on moon|26
argyle socks|26
trombone|26
mind break|26
loose neck ribbon|26
grape hat ornament|26
see-through bikini|26
foreclosure task force (blue archive)|26
clitoris slip|26|clit slip|clitslip
hands on thighs|26
animation paper|26
keytar|26
angel mort|26
symbiote|26
mega stone|26|key stone (pokemon)
tailcoat playboy bunny|26
gashapon|26|gachapon
plaid collar|26
pov cheek grabbing (meme)|26
izayoi sakuya (cosplay)|26
m4 sherman|26|sherman (tank)
single legwear garter|26|single garter
knifed|26
white male swimwear|26
bonfire|26
z flag|26|z-flag
cross tattoo|26
team galactic|26
tapir ears|26
bust measuring|26|breast measuring
puffy chest|26
white tulip|26
stellated octahedron|26
cicada|26
tying footwear|26|tying boots|tying shoes
multiple insertions|26
lego|26
scat|26
holding mushroom|26
shiraitodai school uniform|26
sitting on box|26
brain freeze|26|brainfreeze
holy grail (fate)|26
rainbow print|26
plaid coat|26
silent princess|26
see-through thighhighs|26
no heterochromia|26
hooded shrug|26
gingham apron|26
mustard|26
admiral (kancolle) (cosplay)|26
sandogasa|26
primordial jade winged-spear (genshin impact)|26
roaring|26|roar
holding stethoscope|26|stething
arched soles|26
licking hand|26|hand licking
chaldea security organization|26
recycle bin|26
aria gakuen school uniform|26
stroking another's chin|26|chin tickle
an-94|26
spoken animal|26
hands in own hair|26
virtuous contract|26
white overalls|26
test score|26|exam score|failed exam|failed test|score on paper|test score (paper)
pull cord|26
buster shirt|26
checkered ribbon|26
no hair bow|26
shin strap|26
genie|26|djinn
american football uniform|26
lens flare abuse|26
dragunov svd|26
holding doughnut|26
vertical-striped necktie|26
cum in panties|26
holding baton|26
inward v|26
tabby cat|26
goalkeeper|26
holding gloves|26
ovaries|26|ovary
pet walking|26|dog walking|walking pet|walking the dog
head between pecs|26
naked skirt|26
hand under skirt|26
long sword|26
fukumoto nobuyuki (style)|26
liquid clothes|26
hongbao|26|angpao|lai see|red envelope
gourmet guild (princess connect!)|26
go (board game)|26
silence glaive|26
neck warmer|26|neck gaiter
polka dot pillow|26
necktie between pectorals|26|necktie between pecs
spirit blossom (league of legends)|26
particle cannon case|26
money gesture|26
flying whale|26
frilled babydoll|26
aqua hoodie|26
genshin impact sticker redraw (meme)|26
wringing skirt|26
square pupils|26
bulge press|26
hat loss|26
smoke grenade|26
aerial battle|26
screw hair ornament|26
unworn belt|26|belt removed
bite mark on breast|26
very long tail|26
chupa chups|26
clothes focus|26
flying saucer|26|ufo
sitting on food|26
bamboo screen|26
pincushion|26
blue arm warmers|26
mercury (element)|26
after fingering|26
shoejob|26
no coat|26
striped tank top|26
orange one-piece swimsuit|26|orange swimsuit
male with breasts|26
sewing pin|26
viking|26
see-through bra|26|sheer bra
diary|26
reverse-jointed legs|26|reverse jointed legs
moon print|26
heart-shaped lollipop|26|heart lollipop
lace-up|26
warp pipe|26
new mask of hope|26
mirrored text|26|mirror writing
famicom|26
minecraft (style)|26
rider-tan|26
watercolor effect|26
hirabitai|26
bandaid on stomach|26
pincers|26
reindeer girl|26
caution|26
quiff|26
human head|26
color drain|26
sitting in window|26
hair tattoo|26
naked dogeza|26
spartan (halo)|26
traffic barrier|26
monado|26
mont blanc (food)|26
you work you lose|26
print cape|26
recycling symbol|26
spoken star|26
firefighter jacket|26|fire jacket
third eye on chest|26
crew neck|26
aqua coat|26
wooden ceiling|26
creamer (vessel)|26
ponytail holder|26
poinsettia|26
spasm|26
gradient-tinted eyewear|26
croquette|26
stingray|26
t-34|26
gaze on me! outfit (umamusume)|26
mafia|26
seven-segment display|26
lower eyelashes only|26
disintegration|26
steel beam|26|girder
fake photograph|26|faux photograph
walther wa 2000|26|wa-2000|wa2000|walther wa-2000
shark boy|26
through window|26
human toilet|26
russian clothes|26
holding tongs|26
hoshinoumi academy school uniform|26|hoshinoumi academy uniform
frog costume|26|frog suit|frogsuit
non-circular lens flare|26
feixianji (hairstyle)|26
breakfast|26
cream on body|26
25-ji nightcord de. (project sekai)|26|25-ji night code de. (project sekai)
anatomical nonsense|26
yamcha pose (meme)|26|yamcha pose
brown scrunchie|26
stalking|26
stew|26
gothic architecture|26
team star|26
united kingdom|26|british
fried egg on toast|26
fanning|26
ball busting|26|ballbusting|tamakeri
abbreviated karakusa|26
antlers through headwear|26
grandmother and granddaughter|26
underwear theft|26|panty thief|underwear thief
tootsuki saryou ryouri gakuen uniform|26
laundromat|26
heisei retro|26
baby's-breath|26
furoshiki around neck|26
blindfold lift|26
weapon name|26
bikini briefs|26
cowl neck|26
wooden bridge|26
military coat|26
pokemon egg|26
charging device|26
alternate size|26
plug (piercing)|26|gauge (piercing)
kinomoto sakura (cosplay)|26
animal in clothes|26
between buttocks|26
colored lineart|26
fanning crotch|26
luger p08|26
pink robe|26
koonago|26
kagamine rin (cosplay)|26
glaze lily|26
a6m zero|26
lcl|26
bicycle helmet|26
tsukimi dango|26
ruined for marriage|26
washbowl|26
airport|26
danganronpa 10th anniversary costume|26
late for school|26
wing print|26
vanripper (style)|26
red slingshot swimsuit|26
crosier|26|priest staff (western)
cow hood|26
yaopei|26
highway|26
fart|26
pink check school (idolmaster)|26|pink check school
collar chain (jewelry)|26
sig mpx|26|sig sauer mpx
triquetra|26
loaf of bread|26
artstation username|26
fundoshi aside|26
greek text|26|greek
aqua socks|26|aqua kneehighs
mother and child|26
yellow sports bra|26
red panda girl|26
bolverk|26
headshot|26
hairstyle connection|26
splat roller (splatoon)|26
space station|26
holding cage|26
red overalls|26
moth antennae|26|moth ears
holding goggles|26
armored personnel carrier|26|btr|btr-80
palette swap|26
scimitar|26
reichsadler|26|nazi eagle|parteiadler
v over head|26
jacket over hoodie|26
holding drinking straw|26
release date|26|now on sale
ribbon-trimmed bow|26
book on head|26
halter leotard|26
aphrodisiac|26
gym challenge uniform|26
blueprint (object)|26|blueprint|blueprint|blueprints|schematics
ofuda on nipples|26
feather necklace|26
awkward|26
deva battle suit|26
bottle cap|26
emperor penguin|26
nut (food)|26|nuts (food)
twister|26
thigh focus|26
white rabbit (alice in wonderland) (cosplay)|26
grasshopper|26|grasshoppers
t-pose|26
dog nose|26
cargo shorts|26
breasts on another's back|26|breasts on back
woodland camouflage|26|m81 woodland (camo)|multicam (camo)|woodland pattern
fleet|26
chabudai (table)|26
giant brush|26|giant paintbrush
stone mask (jojo)|26
ikura (food)|26|salmon roe
latex dress|26
tea party|26
no detached sleeves|26
anatomy|26
implied handjob|26
assisted stretching|26
shadow (shadows house)|26
st. lucia academy school uniform|26
menpoo|26
middle w|26
camouflage shorts|26
crash|26
meditation|26
rear-view mirror|26
tavern|26
injection|26
cuffed|26
psychedelic|26|psychadelic
octopus boy|26
ripping|26
japari bus|26
holding hair dryer|26
multiple vaginal|26
underbarrel grenade launcher|26
pectoral squeeze|26
placard|26
destroyer|26
pink weapon|26
crying emoji|26
zanpakutou|26
qilin (mythology)|26|kirin (mythology)
print male underwear|26|print underwear (male)
eyewear lift|26
kubo tite (style)|26|kubo taito (style)
bankai|26
diamond clan outfit|26
step and repeat|26
stuffed carrot|26
sugimori ken (style)|26
pokedex|26
spider tattoo|26
visor lift|26
silver earrings|26
neo zeon|26
pea pod|26
double thumbs up|26
hanging lantern|26
orange sports bra|26
welding mask|26
holding skateboard|26
groucho glasses|26|funny glasses
scarecrow|26
nyoro~n|26
double middle finger|26
hip dips|26
m14|26
cat panties|26
glowing markings|26
heart hair bun|26
giraffe print|26
pink nose|26
newtype flash|26|realization flash
hands on another's arms|26
rabbit mask|26|bunny mask
colored pencil|26|coloured pencil
rabbit vibrator|26|bunny vibrator
dragon costume|26
invisible air (fate)|26|invisible air
andon (lighting)|26
teabag|26|tea bag
violet (flower)|26
plaid sailor collar|26
guinea pig|26
multicolored thighhighs|26
lifting covers|26|lifting blanket
lying on another|26
alternate design|26
hatching|26
blue car|26
red spider lily|26
pocket square|26
s.e.e.s|26
purple nipples|26
salt|26
billiards|26|pool (sport)|snooker
double biceps pose|26
will-o'-the-wisp (mythology)|26
galaxia (sword)|26
template|26|exploitable
censored food|26
gazebo|26
chiester sisters|26|siesta sisters
trellis|26
straw doll|26|waraningyou
torso|26
hina ningyou|26|hina doll set
bear trap|26|foothold trap
mp40|26
pink armor|26
clash|26
spider lily print|26
single over-kneehigh|26
spicy|26
sig p220/p226|26|sig sauer p220|sig sauer p225|sig sauer p226
gacha (game mechanic)|26|gacha
hand on window|26|hands on window
pink mittens|26
barrett m82|26|barrett m107|barrett m82a2|m107|m82|m-82a|m82a1
grey pupils|26
parent and child|26
stuffed dolphin|26
mojo|26|mojyo
shibahama high school uniform|26
sit-up|26
black headdress|26
horse racing track|26
leaf bikini|26|leafbikini
hoe|26
crown bow|26
apron hold|26
unworn swim cap|26|swim cap removed|swimcap removed
grandfather and granddaughter|26
jumpsuit around waist|26
alternate body hair|26
cardboard|26
severed hand|26
stomach punch|26|gut punch|harapan|punch to stomach
jaw drop|26
clutching chest|26
shared thought bubble|26
take it home|26
metal belt|26
ankle bell|26
paizuri on lap|26
n corp. fanatic (identity) (project moon)|26|n corp. (identity) (project moon)
phantom thief|26
heart stickers|26
bait and switch|26
feather fan|26
outer glow|26
foreskin insertion|26
iced latte with breast milk (meme)|26
in locker|26
sponsor|26
matcha (food)|26
colored smoke|26|blue smoke|green smoke|pink smoke|red smoke
holding cooking pot|26
firefly|26
grey feathers|26
sounding|26
imminent paizuri|26
compound bow|26
gensokyo|26|gensoukyou
wet spot|26
ouendan|26
acronym|26
element bending|26
lamb|26
open bikini|26
bamboo fence|26
arcade stick|26
one finger selfie challenge (meme)|26|one finger selfie challenge
vocaloid boxart pose|26
ass on glass|26
traumatized|26
two-tone beard|26
hippopotamus ears|26
japanese tankery league (emblem)|26
putting on headwear|26|putting on hat
golden rose|26
feather coat|26
skull brooch|26
miku collar bikini|26
pan-pa-ka-paaan!|26
magic trick|26
finnish text|26|finnish
cow hat|26
too bad! it was just me! (meme)|26|too bad! it was just me!
floatplane|26
bell sleeves|26
weapon in garters|26
multicolored panties|26
necktie in mouth|26
fn scar|26
black bloomers|26
striped pillow|26
sports sandals|26|hiking sandals|teva sandals
lilith (darkstalkers) (cosplay)|26
guan dao|26
hand fan writing|26
no thank you! (k-on!)|26|no thank you!
sett|26
bra slip|26
hula hoop|26|hulahoop
progression|26
pile of books|26
dark orb (madoka magica)|26
jigsaw puzzle|26
heart-shaped bag|26
gemini (constellation)|26
holding rabbit|26|holding bunny
purple pajamas|26
white horse|26
hanging legs|26
power fist|26
print sash|26|print obi
fainted|26|passed out
layered legwear|26
colored pussy|26
cleaning & clearing (blue archive)|26
braided beard|26
shiranui mai (cosplay)|26
kingdom key|26
molcar|26
reiwa|26
oiled|26
m1903 springfield|26
belly-to-belly|26|belly to belly|stomach-to-stomach
vanity table|26|dressing table
held down|26
starry sky bright (idolmaster)|26|starry sky bright
sea slug ears|26
crossed swords|26|swords crossed
club hair ornament|26
coat of arms|26
open cloak|26
light in heart|26
strip game|26
book focus|26
wii|26
sumo|26
armpit carry|26
character watermark|26
clumsy|26
large buttons|26
reflective surface|26
good ass day|26
carhop|26
love triangle|26
drawn tail|26
black blood|26
breathing on hands|26
mind reading|26
imminent suicide|26
camellia print|26
separated legs|26
neet|25
glowing halo|25
slipping|25
print eyepatch|25
anchor hat ornament|25
yellow hood|25
typewriter|25
holding party popper|25
implied bisexual|25
looking at screen|25
reverse grip handjob|25
south korean flag|25
giving birth|25|birth
laces|25
sled|25
shiromuku|25
exposed brain|25
cracker|25|crackers
world war i|25|/wwi|wwi
blue screen of death|25|bluescreen|bsod
latte art|25|coffee art
holding unworn skirt|25|holding skirt
hip tattoo|25
stereo|25
plum blossom print|25
gradient halo|25
wehrmacht|25
crystal hair ornament|25
half up half down braid|25
in cage|25
excessive nosebleed|25|epic nosebleed
eye socket|25
adjusting shoe|25|adjusting shoes
pop filter|25
charger|25
wet male underwear|25|wet underwear (male)
fur-trimmed mittens|25
nissan skyline|25
glitter dress|25
irony|25
blood elf (warcraft)|25|blood elf
wainscoting|25
unyu|25
corn cob|25
yakitori|25
hydro symbol (genshin impact)|25
half-siblings|25
heel pop|25
lever action|25
mercedes-benz|25
;>|25
griffin & kryuger logo|25|griffin and kryuger|griffin & kryuger
snow shelter|25
holding unworn dress|25|holding dress
chest rig|25
indonesian text|25|indonesian
myoudou gakuen middle school uniform|25
unusually visible|25
hole in wall|25
tenbou|25|riichi stick|tenbo
heian|25
stifled laugh|25
eyebrows visible through hat|25
mature eyes|25
spoken skull|25
royal navy emblem (azur lane)|25
headphones over headwear|25
cape lift|25
alraune|25
hymen|25
strawberry blossoms|25|strawberry blossom
white gemstone|25
fender jazzmaster|25|jazzmaster|psychederhythm psychomaster
dying message|25
tentaclejob|25|tentacle job
birthday party|25
coach|25
incoming pocky kiss|25
constriction|25
connected beard|25
stairwell|25
impact (font)|25
holding screwdriver|25
single wide sleeve|25
mooncake|25
takaramonozu|25
starry moon|25
pumpkin costume|25
fur-trimmed vest|25
sea turtle|25
half crown braid|25
safari jacket|25
ankh necklace|25
butterfly choker|25
no emblem|25
playstation 4|25|ps4
tickling legs|25
tickling stomach|25
no headgear|25
dart|25|darts
triad primus (idolmaster)|25|triad primus
tamagotchi (virtual pet)|25
st. michael's school uniform|25
hair wings|25
digital walkman|25
gradient border|25
holding rocket launcher|25
wiping blood|25
sword print|25
paint stains|25
webbed feet|25
florence nightingale (fate) (cosplay)|25
armless amputee|25
vespa|25
rabbit ear headphones|25|bunny ear headphones
sanshuu middle school uniform|25
polka dot necktie|25
kissing hair|25|hair kiss
bent v|25
companion/af|25
insect cage|25
size comparison|25
tsukimi|25
reeds|25
goldfish scooping|25
string phone|25|cup phone|tin can phone
food as clothes|25
dobermann|25|doberman
transformer|25
wagon|25
omake|25
washing another|25
small stellated dodecahedron|25
maid cafe|25
in shopping cart|25
big bad wolf (cosplay)|25
blood on body|25
cockroach girl|25
modeling|25
rabbit earrings|25|bunny earrings
knights of the round uniform|25
basketball court|25
toy car|25|model car
bomber|25
doppelganger|25
white sweater vest|25
gumroad logo|25
public masturbation|25
teaching|25
slingshot (weapon)|25|slingshot
horizontal bar|25|chin-up bar
paprika private academy school uniform|25
penis milking|25
handle|25
jack-o'-lantern earrings|25
taxi|25
kei truck|25
multiple thigh straps|25
payphone|25
gununu (meme)|25|gumeme|gununu
izakaya|25
ear flower|25
peplos|25
mob face|25
bachi|25
backwards virgin killer sweater|25
bottle to cheek|25
hamster ears|25
pink tattoo|25
cobra (animal)|25
game over|25
price|25
snake bondage|25
strap break|25
rusty trombone|25|trombone (sex act)
costume chart|25
messy sleeper|25
biting cheek|25|cheek bite|cheek biting
relationship graph|25|relationship chart
bunbunmaru|25
cerberus|25
nipple indents|25|innie nipples
tapir|25
other with male|25
extra hands|25
anzio (emblem)|25
snort|25
lace-trimmed bow|25
head under skirt|25
mole on crotch|25
ea (fate)|25|ea (fate/stay night)
photo album|25
collar tabs|25
torn capelet|25|ripped capelet
life fiber|25
key in head|25
paper hat|25
nargacuga (armor)|25
polar opposites|25
ox girl|25
girl staring at guy's chest (meme)|25|girl staring at guys chest (meme)|pectoral envy (meme)
eiffel tower|25
ultra instinct|25
propaganda|25
corset piercing|25
swimsuit hanger|25
two-handed sword|25
juggling|25
zooming in|25
wax|25
album name|25
asmr|25
brodie helmet|25
scuba gear|25
tonguejob|25
bread bun|25
seahorse|25
zebra ears|25
finger gun to head|25
hair through hood|25
tool belt|25
hair between horns|25
giant snake|25
green helmet|25
clock hands|25
akademiya uniform|25
sitting on pillow|25|pillow sitting
chest bow|25
frozen frog|25
slime boy|25|goo guy|slime guy
purple buruma|25
indirect kiss|25
drainpipe|25
yor briar (cosplay)|25
silver bikini|25
fossil|25
shrine bell|25
minimalism|25
see-through bodysuit|25|sheer bodysuit
robot dragon|25|mechanical dragon
walkman|25
feather-trimmed jacket|25
kendama|25
height mark|25
pokemon on back|25
flannel|25
hoshino ai's pose|25
downpants|25|down pants
ichininmae no lady|25
orgasm denial|25
mosquito coil|25
yellow eyeshadow|25
flaming halo|25
brazil|25|brazilian
impossible hair|25
wardrobe|25
blue slingshot swimsuit|25
mushroom hat|25
just as planned (meme)|25|just according to keikaku|just as planned
spoken emoji|25
purple shawl|25
sex ed|25
aoshidan school uniform|25
hand on another's wrist|25
half-heart hands|25
ok sign over eye|25
polka dot scarf|25
human chair|25
pony play|25|ponyplay
tackle|25
mac-10/11|25|mac-10|mac10|mac-11
fatigues|25
crotchless leotard|25
octagram|25
mash kyrielight (cosplay)|25
hair half undone|25|hair half down
shield print|25
blush visible through hair|25
skinny dipping|25
asymmetrical dress|25
multicolored sleeves|25
table tennis ball|25|ping pong ball
jet airliner|25|jumbo jet
3d glasses|25
humming|25
swallow (bird)|25
t-back|25
streetcar|25|tram
tail flower|25
impressionism|25
leather skirt|25
pointing sword|25
ceiling fan|25
jack daniel's|25
mickey mouse ears|25
pantyhose around one leg|25
holding lead pipe|25|holding industrial pipe
hand to forehead|25
on flower|25
porsche|25
pink shawl|25
slav squatting|25|delinquent squatting|yankee squatting
dancer (fire emblem: three houses)|25|dancer (three houses)
mahjong table|25
heavy metal|25
umapyoi densetsu|25
searching|25
chain earrings|25
cigarette butt|25
hand in pants|25
holding case|25
i heart...|25|i love...
holding chess piece|25
embroidered bra|25
black pajamas|25
sleeveless turtleneck dress|25
shihakusho|25
aoqun|25
biting head|25|head bite|head biting
scaffolding|25
rabbit ornament|25|bunny ornament
cross-laced shorts|25
formula racer|25
mandibles|25
ass freckles|25
applying manicure|25|manicure
holding hand grip|25
red garter straps|25
on cloud|25
unworn armor|25|armor removed
model|25
decantering|25
riding dragon|25|dragon rider|dragon riding
2003|25
long nipples|25
gradient necktie|25
dog print|25
tape maebari|25|tape on pussy
cat-shaped pillow|25|cat pillow
rokubanchou school uniform|25
stopwatch around neck|25
height conscious|25
red stripes|25
single half glove|25
vhs artifacts|25
ohisashiburi (style)|25
black sun|25
tit (bird)|25
flat chest joke|25
eargasm|25
ribbed cardigan|25
imminent death|25
crossed fingers|25
chaos emerald|25
brown headband|25
instant soba|25
plate stack|25
ears through hood|25
plaid socks|25
mizura|25
lady yu doll|25
peach hair ornament|25
armored legwear|25
piercing through clothes|25
jacket tug|25
thick neck|25
toy gun|25
vs seeker|25|vs. seeker
saw cleaver|25
grandmother and grandson|25
unicorn girl|25
tifa lockhart (cosplay)|25
bisected|25
kissing object|25|object kiss
cleaning brush|25
husky|25
nt-d|25
spike ball|25
gold nails|25|gold fingernails
yin yang hair ornament|25
uno (game)|25
frilled coat|25
meatball|25
holding spork|25
a-pose|25
applying sunscreen|25
photon ray (fate)|25|photon ray
undone bowtie|25
vertical-striped scarf|25
human tower|25
kagune (tokyo ghoul)|25
scuba|25
lid|25
bluebird|25
firecrackers|25|firecracker
slipper bathtub|25
hijab|25
striped camisole|25
gold saint|25
after cunnilingus|25
towel on one shoulder|25
scorpion|25
handjob over clothes|25
enkidu (weapon) (fate)|25|enkidu (weapon)
tentacle clothes|25
holding shell|25
shoulder-to-shoulder|25
turnip|25
belly rub|25
cape hold|25
black order uniform|25
meerkat ears|25
white devil|25
game cartridge|25
yukadon|25
holding cannon|25
nipple torture|25|nipple pain
panties in mouth|25
pants under shorts|25
saturated|25
tasmanian devil ears|25
aqua belt|25
sewing machine|25
gradient tail|25
back turned|25
white raincoat|25
urine meter|25
wiping forehead|25
fender precision bass|25|precision bass
holding bomb|25
on wall|25
ukulele|25|ukelele
7-eleven|25
studded garter belt|25
badminton racket|25
sweets bird|25
snow halation|25
battoujutsu stance|25
green pepper|25
folding stock|25
german suplex|25
thick outlines|25
bodycon|25
miki sayaka (cosplay)|25
holding folder|25
whispering in ear|25
uzi|25|imi uzi
orange collar|25
nipple bells|25
lee-enfield|25
backless pants|25|assless pants
sitrus berry|25
banana slice|25
checkered bikini|25
bad neck|25
jack-o'-lantern print|25
glowing clothes|25
sound wave|25
double finger gun|25
saunders (emblem)|25
huadian|25
lipstick mark on testicles|25
quimbaya airplane|25
black mittens|25
holding golf club|25
implied murder|25
nakai (waitress)|25
shipwreck|25
whale print|25
newhalf with male|25|male with newhalf
sanada clan (emblem)|25
weight|25
wonderlands x showtime (project sekai)|25
swim goggles|25
washing back|25
pirate ship|25
ornate|25
clockwork|25
up sleeve|25
wrinkled fabric|25
stalactite|25
giant tree|25
lasso|25
buruma around one leg|25
stuffed eggplant|25
watermelon hair ornament|25
straylight (idolmaster)|25
gattai|25
wet legwear|25
boy and girl sandwich|25
blowing whistle|25
rope marks|25
block (minecraft)|25
optical illusion|25
nobori|25
ferrari|25
anteater ears|25
savannah|25
zombification|25
drifting|25
naked belt|25
two-tone capelet|25
swaying|25
garlic|25
gold horns|25
spiral staircase|25
crab on head|25
death note (object)|25
tehepero|25
inflatable armbands|25|floaties|water wings (swim aid)
eye beam|25|eyebeam
breast pump|25
pet shaming|25
rags|25
removing mask|25
shirt under sweater|25
implied prostitution|25
holding trophy|25
presenting another|25
penetration through clothes|25
floral arch|25
cross-laced sandals|25
sanbaka (nijisanji)|25
babywearing|25
nyotaimori|25|serving food on female
matching hairstyle|25
rowboat|25
chicken nuggets|25
see-through gloves|25
rpg-7|25
rope around neck|25
frilled bonnet|25|ruffled bonnet
komainu tail|25
chi-hatan school uniform|25
shichirin|25
hrothgar|25
cammy white (cosplay)|25
video call|25
apple hair ornament|25
dress aside|25
sexual exercising|25
emaciated|25|anorexic|scrawny|very thin
simulated footjob|25
money bag|25|moneybag
black stripes|25
flick|25
diagonal-striped shirt|25
jack (playing card)|25
tramp stamp|25
holding oar|25
fan screaming at madison beer (meme)|25
doritos|25
t t|25
incense burner|25
luxury ball|25
rainbow flag|25|gay pride flag
prydwen (fate)|25|prydwen
piston|25
sith|25
oktoberfest|25
sandstar|25
guarana antarctica|25
raccoon boy|25|tanuki boy
cheytac m200|25|cheytac intervention
dizzy|25
railroad signal|25|railway signal
nattou|25|natto
male lactation|25|lactation (male)
fake censor|25|unnecessary censorship
covered piercing|25
image macro (meme)|25|macro
gardening|25
green innertube|25
my dear vampire (idolmaster)|25|my dear vampire
knife in head|25
hand on another's mouth|25
nipple press|25
pile|25
mihama junior high school uniform|25
gondola|25
paizuri over clothes|25
ichimegasa|25
yellow shawl|25
rocking chair|25
holding bento|25
mine (weapon)|25|land mine
frog headband|25
hakuryou high school uniform|25
valley|25
stance (vehicle)|25
beef|25
fat pikachu|25|fat pikachu (meme)
gag around neck|25
peanut|25
star cutout|25
rough time school (idolmaster)|25|rough time school
oppai mochi|25
kneepit sex|25|knee pit sex
removing glove|25
suzumiya haruhi (cosplay)|25
red ribbon army|25
black unitard|25
muscle car|25
veiny thighs|25
waffle cone|25
two-sided gloves|25
vibrator in anus|25
ara ara|25
oni costume|25
predicament bondage|25
shelf bra|25
head pinned down|25
uwu|25
spacecraft turret|25
unworn headgear|25|headgear removed
floating breasts|25
triple wielding|25|triple wield
ashes|25
scarf bow|25
pear shaped figure|25
willow|25
dahlia|25
fabric|25
soapland|25
distress|25
kooribata|25|shaved ice flag
sanbou|25
geokinesis|25|earth magic|earth manipulation
alchemy|25
shirt tan|25
pokemon day|25
go back!|25
eating hair|25
cunnilingus gesture|25
nagatekkou|25
legendary super saiyan|25
snoring|25
condenser unit|25|aircon condenser|air conditioner condenser|outdoor unit
headboard|25
shogi piece|25|shougi piece
sheep boy|25
sun glare|25
snoot challenge|25
komainu girl|25
tedeza rize's school uniform|25
jack-o'-lantern ornament|25
arrest|25
wafer|25
platform|25
playstation 5|25|ps5
intravaginal futanari|25
card game|25
untied bikini bottom|25
holding candy apple|25
lion mane|25
fuse tail|25
irasutoya challenge|25
jaguar boy|25
partially opaque glasses|25|half opaque glasses
pink buruma|25
karate|25
blue hawaii|25
skull choker|25
hamster girl|25
bondage mittens|25
pink clouds|25|pink cloud
censored with cum|25
rolling pin|25
projectile trail|25|bullet trail|tracer fire
hands on legs|25
coin (ornament)|25
wrists extended|25
holding anchor|25
sitting on roof|25
fruit print|25
holding shuriken|25
sock dangle|25
nodding|25
tail pull|25
orange feathers|25
o-ring dress|25
floppy disk|25
under another's clothes|25
neglect play|25
hope's dusk (apex legends)|25|wraith's kunai
tennis net|25
softboiled egg|25|soft-boiled egg
claw hammer|25
ape|25
dragonstone|25
blue leggings|25
bowling ball|25
e16a zuiun|25
prehensile tongue|25
circuit board|25|circuitboard
geass|25
inkbrush (splatoon)|25
half moon|25
tail insertion|25
print scrunchie|25
fly agaric|25
slot machine|25
suomi kp/-31|25
tweet|25
crescent choker|25
lipps (idolmaster)|25
hoop skirt|25
barn|25
native american headdress|25
black panther|25
multicolored polka dots|25
celtic cross|25
rake|25
blood on mouth|25
see-through camisole|25
two-tone bra|25
red goggles|25
punishment|25
lace-trimmed ribbon|25
holding boots|25
food writing|25
wireless sex toy controller|25|wireless sex toy control
lappet|25
knuckle hair|25
disdain|25
soviet army|25|red army
visible ears|25
bandage on knee|25
red flag|25
holding gourd|25
smash invitation|25
earth eleven|25
kyoto|25
air jordan 1|25
french horn|25
chinese lantern (plant)|25|alkekengi|hozuki (plant)|physalis (plant)
imageboard colors|25
dragonfly wings|25
knotting|25
tawawa challenge|25
sesame seeds|25
soy sauce bottle|25
cancer (constellation)|25
sex toy pull|25|anal beads pull
l'ecole des cinq lumieres school uniform|25
low horns|25
pink hood|25
spas-12|25
card between breasts|25
lipstick mark on breast|25
artoria pendragon (lancer alter) (royal icing) (fate) (cosplay)|25
shirt behind neck|25|shirt around neck
skis|25|ski
stenciled rose|25
knee to chest|25
insult|25
removing shoes|25
cheek piercing|25
over the nose gag|25|over the nose gagged
entry plug|25
yakiniku|25
dollar bill|25
floral print sash|25
licking weapon|25
power strip|25|power board|surge protector
moire|25
accordion|25
fruit bowl|25
downward dog|25
vertical-striped one-piece swimsuit|25|vertical-striped swimsuit
idea|25
instant udon|25
school nurse|25
lambent light|25
bioluminescence|25
music stand|25
against table|25
reisen udongein inaba (cosplay)|25
digital camouflage|25|marpat|pixelated camouflage
paw-shaped pupils|25|paw print-shaped pupils
compression sleeve|25
splattershot jr. (splatoon)|25|splattershot jr (splatoon)
margherita pizza|25
browning m2|25|m2hb
under skirt|25|under dress
sun tattoo|25|sun tattoos
phone with ears|25
leo (constellation)|25
super saiyan 3|25
off-shoulder leotard|25
isopod|25
chimame-tai|25
wrapped bento|25|wrapped obentou
spoken light bulb|25|spoken lightbulb
torn ribbon|25
yuzu (fruit)|25
erhu|25
ice cream bar|25
mixed-sex combat|25
extra digits|25|extra digit|extra fingers|polydactyly
sleepover|25|pajama party|pajamas party|slumber party
maple tree|25
exhaust pipe|25
no smoking|25
torn leggings|25|ripped leggings
nose hook|25
blood trail|25
calling|25
heel-less heels|25
cheetah print|25
red tunic|25
dismemberment|25
vaginal prolapse|25|uterine prolapse
forearms|25
food-themed ornament|25|food themed ornament
selection university (emblem)|25
togenashi togeari|25
raw meat|25
ouroboros|25
avalon le fae (fate/grand order)|25
two-tone pantyhose|25
panties under bike shorts|25
hermit crab|25
holding collar|25
smelling hair|25
ladybug ornament|25
maid leotard|25
outer senshi|25
lunar tear|25
sulking|25
minecraft pickaxe|25|diamond pickaxe
bolter|25
6koma|25
adjusting hood|25
jian (weapon)|25
stake|25
desktop (computing)|25|windows desktop
holding ticket|25
transgender flag|25
sword of dios|25
eyepatch lift|25
canards|25
eel boy|25
kendo|25
fan hair ornament|25
sunshower (e.g.o)|25
playing flute|25
teaspoon|25
holding lamp|25
spoken symbol|25
chameleon tail|25
removing legwear|25
face filter|25
hand around neck|25
all the way through|25
african wild dog print|25
bola (weapon)|25
ford|25
keffiyeh|25|shemagh
crotchless swimsuit|25
frisbee|25
glowing earrings|25
covered groin|25|crotch outline|groin outline
card in mouth|25
lace thighhighs|25
wandenreich uniform|25
flower braid|25
orange hair ornament|25
airgetlam (fate)|25
sneer|25
awakening (sennen sensou aigis)|25
choujuu gigaku|25
blue mask|25
straw hat pirates|25
boar boy|25
hanafuda earrings|25
adult baby|25|adultbaby
green apple|25
comedic sweatdrop|25
master ball|25|masterball
vertical-striped bodysuit|25
holding walkie-talkie|25
curly sidelocks|25
body jewelry|25
powered wheelchair|25
fish tattoo|25
voodoo doll|25
stirrups (riding)|25|stirrups
yellow robe|25
muzzle device|25|flash hider|flash suppressor|muzzle brake
age switch|25|age swap
siamese cat|25
sofmap background|25
gris swimsuit|25
ghost hands|25
poverty|25|poor
design speculation|25
pecha berry|25
shirt on shoulders|25
triforce print|25
yellow male underwear|25|yellow underwear (male)
vitarka mudra|25
sunrise stance|25|brave perspective
science|25
raizen high school uniform|25
aqua eyeshadow|25
cheetah ears|25
cassiopeia (constellation)|25
h (letter)|25|h
tanline peek|25
white wolf|25
h&k psg1|25|psg-1
sneaking|25
cross facial mark|25
doughnut innertube|25
breakdance|25
alpaca girl|25
saishi|25
against door|25
mapo tofu|25|maabou doufu|mapo doufu|mapotofu
aura bullying (meme)|25
pile bunker|25
fishing net|25
dazed|25
wireless|25
libra (constellation)|25
macaron hair ornament|25
cake hair ornament|25
blue light|25
brown hood|25
axent wear|25
genderswap (otm)|25
zweihander|25
christmas tree hair ornament|25
naked lab coat|25|naked labcoat
bakuzan|25
hover bike|25
corked bottle|25
team plasma|25
mounting|25
bouncing pecs|25
torn boots|25
sunbathing|25
toy block|25
large ribbon|25
bad end precure|25
display|25
2002|25
scone|25
blood drop|25
orange peel|25
looking at hands|25
stepladder|25
fur-trimmed robe|25
crooked eyewear|25|eyewear slip
kochiya sanae (cosplay)|25
caress|25
cool & sexy (idolmaster)|25|cool & sexy(idolmaster)
covering head|25
satin bra|25
new york city|25|new york
cum on food|25
exposed bone|25
ai-generated art (topic)|25
nen (hunter x hunter)|25
h&k g36|25|g36
french cruller|25|cruller
cross calibur (fate)|25
gold thighlet|25
sphinx|25
x-ray glasses|25
splat charger (splatoon)|25|splatterscope (splatoon)
pink armband|25
2011 tohoku earthquake and tsunami|25|2011 sendai earthquake and tsunami
holding candy cane|25
broken plate|25
lace-up top|25
finger to tongue|25
double bass|25|contrabass
cum in navel|25
grilled eel|25
orange tabard|25
water world|25
whisp|25
railgun (misaka mikoto)|25
shadow (persona)|25
sword of st. catherine (fate)|25
toe seam|25
jogging|25
bard|25
lamborghini|25
keizoku (emblem)|25
dildo gag|25|penis gag
ttgl eyecatch|25
under umbrella|25
holding ears|25
eyes visible through eyewear|25
tornado|25
tooth gap|25
tying apron|25
sharp tail|25
giant hand|25
demon costume|25
pink overalls|25
vertical-striped coat|25
chainsword|25
zaft uniform|25
spilled milk|25
cleanup fellatio|25
paper doll|25
panty tug|25
graph|25
blacksmith|25
three sizes|25
v sisters|25
fur sleeves|25
super famicom|25
skull collar|25
houshou marine (cosplay)|25
cross-laced one-piece swimsuit|25
digging|25
blue haori|25
burp|25
miniature|25
spoken number|25
suzuki (company)|25
opening|25
golf|25
no horns|25|no horn
fishbowl helmet|25
tsukumogami|25
rhongomyniad (fate)|25|rhongomyniad
rabbit panties|25|bunny panties
howa type 89|25
lightning bolt earrings|25
star bracelet|25
shipping container|25
panties day|25|pantsu no hi
subaru (brand)|25
moon rabbit|25
following|25
sakura kyoko (cosplay)|25
ham|25
framed insect|25
tiger hood|25
pants lift|25
damage numbers|25
broken arm|25
double helix|25
holding flamethrower|25
stuffed tiger|25
grey mask|25
too many birds|25
dim lighting|25
pink brooch|25
in trash can|25
thigh sheath|25
energy drain|25
attack helicopter|25
receding hairline|25
bear hat|25
totenkopf|25
calla lily|25
ak-74|25
battle standard|25
ppsh-41|25
unbuttoning|25
sentient stuffed toy|25
spiked thighlet|25
watercolor background|25
postcard|25
blizzard|25
candle wax|25
pussy jewelry|25
smelly armpits|25
pp tenshi t-shirt|25
barbie mugshot (meme)|25
trick-or-treating|25
l85|25|enfield sa-80
laguz (fire emblem)|25
suction cup dildo|25
leaf earrings|25
digivice|25
date pun|25
people's liberation army|25
striped footwear|25
snowflake ornament|25
see-through skirt layer|25
bio lab|25
hat under hood|25
sunflower seed|25
starpiece memories (idolmaster)|25|starpiece memories
here's johnny! (meme)|25|here's johnny!
pec pov (meme)|25|yur oc like this (meme)
boar mask|25
fruit background|25|/fruitbg
mirror image|25
purple slingshot swimsuit|25
pepperoni|25
stun gun|25
mantis girl|25
knee strap|25
heart arms duo|25
wuthering heights (identity) (project moon)|25
tenshi kaiwai|25
alligator|25
holding cable|25
bitten apple|25
ribbed swimsuit|25
zipper bikini|25
globus cruciger|25
after rain|25
print coat|25
shirt hold|25
textbook|25
unofficial sailor senshi uniform|25|sailor senshi costume
cheating (competitive)|25
tsuruga school uniform|25
x anus|25
teleport|25
sarong lift|25
swedish flag|25
herb|25
applying pedicure|25|pedicure
chameleon|25
toy airplane|25|toy plane
taurus (constellation)|25
kamui (kill la kill)|25
brown tunic|25
moon stick (sailor moon)|25|moon stick
under shot|25
military rank insignia|25
weapon in mouth|25
hatchet (axe)|25|western hatchet
picnic blanket|25
alternate body fluid|25|alternate blood|alternate saliva
stuffed orca|25
back hair|25
nipple tweak through clothes|25
elizabeth tower|24|big ben
spade earrings|24|spade earring
flour|24
liu association (identity) (project moon)|24
nipple tassels|24
spike piercing|24
floating crown|24
implied death|24
mma gloves|24|grappling gloves
two-tone choker|24
multiple moons|24
lectern|24
bodysuit pull|24
toucan|24
misaki high school uniform|24
holding crayon|24
gibson brands inc|24
two-tone socks|24
calamity queller (genshin impact)|24
pal (creature)|24
firewood|24
hooded leotard|24
arrow in head|24
window fog|24
itasha|24
belly dancing|24
ryokan|24
original remodel (kantai collection)|24
mazda rx-7|24
marijuana|24
salt bae (meme)|24
nepolabo|24
muntins|24
mail|24
biting own thumb|24|thumb bite|thumb biting
japanese postal mark|24
united states navy|24
mvp|24
bee costume|24|honey bee girl outfit
bamboo print|24
brown sky|24
steam from mouth|24
pink serafuku|24
chocolate doughnut|24|chocolate donut
black car|24
pink tube top|24
thompson/center contender|24|thompson contender
newhalf with female|24|female with newhalf
pokegear|24
holding eyeball|24
overpass|24
clarinet|24
sea slug|24
puffer fish|24|blowfish
dinosaur boy|24
megumin (cosplay)|24
hair scarf|24
link (cosplay)|24
churchill (tank)|24
raft|24
hyottoko mask|24
green suspenders|24
volumen hydragyrum (fate)|24|volumen hydragyrum
karasuno volleyball uniform|24
flandre scarlet (cosplay)|24
no hairband|24
yume no tsue|24
brush stroke|24
otter girl|24
lanchester smg|24
famas|24
fur-trimmed armor|24
maxim tomato|24
checkered bowtie|24
black gemstone|24
holoadvent|24
collared cloak|24
waist poke ball|24|waist pokeball
business casual|24
inverted colors|24
dive ball|24
synthesizer|24
flipping food|24
chinese armor|24
dvd case|24
treehouse|24
seabird|24
homework|24
o-ring strap|24
piloting|24
videocassette|24|vhs|vhs cassette|video cassette|video tape|videotape
hurricane glass|24
repairing|24
hands on table|24
smartwatch|24
circle cutout|24
flat top chef hat|24
mermaid costume|24|mermaid suit
kuuhaku to catharsis|24|emptiness and catharsis
no navel|24|no belly button|no bellybutton
shibuya (tokyo)|24
ankle scrunchie|24
pink nightgown|24
sandbag|24
kujo jotaro's pose (jojo)|24
h&k g3|24|g3
sticker on arm|24
seven sisters high school uniform|24
eyewear in mouth|24|glasses in mouth
seafloor|24|ocean bottom|ocean floor
hatch|24
hidden camera|24|spycam
eevee (cosplay)|24
lightning ahoge|24
daifuku|24
change in common sense|24
anal fisting|24
ribbon-trimmed apron|24
light persona|24
night battle idiot|24
japan ground self-defense force|24|jgsdf
rainbow bikini|24
double vaginal|24|double vaginal penetration
fin funnels|24
censored gesture|24|censored finger
blue babydoll|24
fire flower|24
frieren blowing a kiss|24|frieren blowing a kiss (meme)
white innertube|24
tsuba (guard)|24
breast curtain lift|24
seasons|24
planter|24
holding boxcutter|24
i've never seen a guy recreate this successfully tbh (meme)|24
zhijupao|24
accessories|24
creeparka|24
print pillow|24
black fire|24|black flame
flashbang|24
chinstrap beard|24
st. hermelin school uniform|24
samoyed (dog)|24
souffle pancake|24
blood on feet|24|bloody feet
fn fal|24
clothes rack|24
test tube rack|24
sig mcx|24|sig sauer mcx|sig sauer mcx spear
colorful festival (project sekai)|24
heart ear ornament|24
through painting|24|coming out of painting|coming out of portrait
hippopotamus|24
chemistry|24
ragnell|24
holding utensil|24
holding bullet|24
condom wrapper in clothes|24|condom in clothes
xbox 360|24
oreo|24
cinderella bust|24
asymmetrical bodysuit|24
snow boots|24
playstation 2|24|ps2
familiar (madoka magica)|24
parakeet|24
open towel|24
cheshire cat (alice in wonderland) (cosplay)|24
hut|24
holox|24
black gothic dress (idolmaster)|24
chireiden|24
hishimochi|24
lightning glare|24|electric eye contact
stationery|24
holding tennis racket|24
striped apron|24
hand on own ankle|24
phoenix print|24
reverse ryona|24
finger to head|24
old maid|24
multilingual|24
pot on head|24
wii remote|24|wiimote
frilled boots|24
umbrakinesis|24|dark magic|darkness manipulation
excalibur (fate/prototype)|24
rebellion (sword)|24
trim brush|24
paper child|24
titans (gundam)|24
pomeranian (dog)|24
solar eclipse|24
color switch|24
remilia scarlet (cosplay)|24
culottes|24
thumb in pocket|24
stuffed dinosaur|24
key earrings|24
portuguese text|24|portuguese
roe|24
united states army|24
human dog|24
bagua|24|ba gua|eight trigrams|hakke
naked raincoat|24
nipples pressed together|24
stapled|24
pile of skulls|24|skull pile
fuse|24
ember celica (rwby)|24
flat sign|24
squishing|24
side-view mirror|24|side mirror
crossed out|24
saikai academy school uniform|24|saikai academy uniform
atom|24
simulated paizuri|24
horse dildo|24
pecjob|24|male paizuri|pec fuck|pecfuck
namekian|24
grey jumpsuit|24
triple scoop|24
skull-shaped hat|24
wooden staff|24
highleg dress|24
black santa costume|24
white tabard|24
pectoral lift|24
titan (titanfall)|24
tsuchinoko|24
butter knife|24
bunting|24
carrot-shaped pillow|24|carrot pillow
speculum|24
animal charm|24|animal keychain
pov peephole|24
taiwan|24|republic of china (post-1949)
strawberry milk|24
queue|24|lining up|waiting line
championship belt|24
asymmetrical breasts|24|lopsided breasts
churro|24
kerosene heater|24
fuck-me shirt|24
jessie (pokemon) (cosplay)|24
numbers' uniform|24
dna|24|dna strand
danmaku comments|24|bilibili danmu|niconico comments
beaver tail|24
nose art|24
mug writing|24
extra tails|24
w corp. (identity) (project moon)|24
eighteen (fate)|24
mutation|24
aogami high school uniform|24
orange visor|24
downturned eyes|24
unworn blindfold|24|blindfold removed
shirt cut meme|24|shirt cut (meme)
wooden railing|24
corner|24
ribbon-trimmed hairband|24
double breast sucking|24
sig 516|24
wing cape|24
expectation vs. reality|24|expectations/reality
japan maritime self-defense force|24|jmsdf
shoe loss|24
french girly|24
no scar|24
pull out|24
adapted weapon|24
groping motion|24
troll (homestuck)|24
lens eye|24
warp star|24
leather strap|24
padoru (meme)|24|padoru
purple blood|24
samus aran (cosplay)|24
zipper footwear|24
snot trail|24
faerie knights (fate)|24
transparent fan|24
hakama lift|24
product girl|24
two-tone nails|24
holding wreath|24
palanquin ship|24
sagging testicles|24
torn vest|24
yomiyama north junior high school uniform|24
burning building|24
eyes of grima|24
bunny ears prank|24|bunny ears gesture|v (bunny ears)
condom thigh strap|24
orange print|24
kissing animal|24
pineapple slice|24
cloud focus|24
tuxedo shirt|24
fatherly|24
blood on gloves|24
saya (scabbard)|24
aqua rose|24
hololive gamers|24
okonomiyaki|24
execution|24
chevrolet|24
orange pubic hair|24
wolf pelt|24
earmuffs around neck|24
gold leotard|24
why dis ninja look so mad (meme)|24
presenting anus|24
yellow car|24
pig boy|24|pig man
polka dot neckerchief|24
holding rattle|24
heart on cheek|24
saliva swap|24
engulfing lightning (genshin impact)|24
weapon connection|24
thumb to mouth|24
mosaic background|24
funeral|24
striped leotard|24
mini santa hat|24|tiny santa hat
impossible towel|24
laevatein (tail)|24
ornate clothes|24
kindergarten teacher|24
skylight|24|ceiling window|skylight (architecture)
black tears|24
taco|24
naked cardigan|24
cavalier hat|24
iron fence|24
rizu-kyun (cosplay)|24
skeletal wings|24|bone wings
single-lens reflex camera|24|single lens reflex camera|slr|slr camera
bust (sculpture)|24
paper chain|24
construction site|24
purple overalls|24
black fundoshi|24
rabbit background|24|bunny background|/rabbitbg
lantern on liquid|24
underwater sex|24
shosei|24
penguins performance project (kemono friends)|24
pangu terminal (wuthering waves)|24
tank (container)|24
manually-operated mounted gun|24
antler ornament|24
spicebush (e.g.o)|24
poking belly|24|belly poke
holding scale|24
chocolate on hand|24|chocolate on fingers
looking through scope|24
frog hood|24
rope walking|24
mining helmet|24
persona eyes|24
yari|24
twitch logo|24
kawaii boku to 142's (idolmaster)|24|kawaii boku to 142's
av idol|24
lifeguard chair|24
too many books|24
pestle|24
haori himo|24
tweezers|24
game boy advance|24|gameboy advance
burnt food|24
veiny face|24
black visor|24
hobble|24
on animal|24
h&k p30|24
curled tail|24
diner|24
winged unicorn|24|alicorn
elemental (creature)|24
paper kabuto|24
garage|24
figure skating dress|24
biting another's finger|24
working|24
gymnastics ribbon|24
convention greeting|24|convention greetings
philosopher's stone|24
u.a. cheerleader uniform|24
dorayaki|24
#unicus (idolmaster)|24|#lookingforaunitname (idolmaster)
holding rock|24
spiked dildo|24|studded dildo
unworn sweater|24|sweater removed
pov cheek warming (meme)|24
anime ace (font)|24
nasa logo|24
walkman nw-s203f|24
rugby uniform|24
frutiger metro|24
snowscape|24
tracen winter coat|24
trample|24
semi-transparent|24
hair over crotch|24
anus cutout|24
raimon school uniform|24
pepper shaker|24
choice|24
scarf pull|24
feather collar|24
jaeger (pacific rim)|24
year of the monkey|24
olive|24
iced coffee|24
single hair streak|24
senriyama school uniform|24
implied rape|24
akm|24
anti-rain (girls' frontline)|24|anti-rain (girls frontline)
bikini over clothes|24
chest hair peek|24
unison (nanoha)|24|unison
wood carving tool|24
golden shower|24|peeing on another
piercing pull|24
substitute (pokemon)|24
anteater tail|24
after footjob|24
cs/ls06|24
kfp|24
unworn vest|24|vest removed
ohitsu|24|meshibitsu
studded jacket|24
fishnet fabric|24
drying clothes|24
umbrella gun|24
skull tattoo|24
holding magazine (weapon)|24
leather suit|24
licking blood|24
glowing skin|24
mad hatter (alice in wonderland) (cosplay)|24
mole (animal)|24
biting finger|24|finger biting
striped headband|24
gyuudon|24
1up|24|extra life
myouga (plant)|24
mismatched thighhighs|24
pentagon (shape)|24
golden retriever|24
nissan silvia|24
multicolored pantyhose|24
mechanical tentacles|24
mobile trace suit|24
strawberry earrings|24
green male swimwear|24
fire hydrant|24
metal bikini|24
snow leopard boy|24
animal ears helmet|24
back muscles|24
mouse on head|24
gyari (imagesdawn) (style)|24
clone harem|24
dojikko pose|24
news|24
single arm guard|24
ice cream hair ornament|24
holding snowball|24
cardigan lift|24
crazy grin|24
crystal horns|24|crystal horn
taunting|24
electro symbol (genshin impact)|24
penguin logistics (arknights)|24
robot dog|24
pink helmet|24
august|24
gold teeth|24
primogem|24
itou ikuko (style)|24
drinking pee|24|pee drink
blue crown|24
leopard|24
irezumi|24|yakuza tattoo
june|24
gnosis (genshin impact)|24
artist's hand in frame|24
necromancer|24
marching band baton|24
spring (object)|24
extra breasts|24|multibreast|multiple breasts|polymastia
character pillow|24
make-up work club (blue archive)|24
scuba tank|24
cockatiel|24
july|24
yoko littner (cosplay)|24|yoko ritona (cosplay)
oppai challenge|24
ice pack|24
snowflake earrings|24|snowflake earring
human (warcraft)|24
chokutou|24
alpha pokemon|24
blackmail|24
partially immersed|24
theater|24
aeug|24
red fundoshi|24
other with female|24
leaning out of window|24
blade lineage (identity) (project moon)|24
dialogue options|24
dawn (pokemon) (cosplay)|24
spotted fur|24
carro veloce cv-33|24
hair branch|24
spotted hair|24
gold buttons|24
pajamas challenge (meme)|24
grey helmet|24
ferret ears|24|ferretmimi
purity seal|24
knightmare frame|24
wavy eyebrows|24
biting nipple|24|nipple bite|nipple biting
soft focus|24
gimp mask|24
matryoshka doll|24|babushka doll|nesting doll|russian nesting doll
print innertube|24
airpods|24
fake box art|24
patting lap|24
hecatia lapislazuli (cosplay)|24
swimsuit theft|24|swimsuit thief
broken pillar|24
gon-san|24
jupiter (planet)|24
yuujo|24
green blood|24
nut (hardware)|24|nuts (hardware)
holding laptop|24
conveyor belt|24
ankle flower|24
small penis humiliation|24
fur bracelet|24
christmas tree costume|24|christmas tree (cosplay)
heart ring choker|24
frilled necktie|24
millennium science school logo|24
gerwalk|24
number hair ornament|24
peter pan collar|24
hookah|24
yellow sarong|24
lazulight|24
biting another's tail|24
grilled fish|24
shoe belt|24
penguin hat|24
bandaged tail|24
panty mask|24
pantsing|24|sharking
smother|24
flower hat|24
anal invitation|24
dynamo roller (splatoon)|24
applying lipstick|24
chop|24
frog boy|24
single sode|24
kukri|24
shared bed|24
sotoba|24
bar soap|24
painting fingernails|24|painting nails|painting nails
unworn ribbon|24|ribbon removed
spoken sparkle|24|spoken sparkles
orange sarong|24
single sleeve past fingers|24
holding dice|24
praetor suit|24
playing bass guitar|24
first high school uniform|24
guan hat|24
h&k usp|24|h&k usp compact|usp
parasite|24
plant on head|24
pink cloak|24
volkswagen|24
pork|24
holding chibi|24
spell|24
akg|24
walkure (macross delta)|24
needle sword|24
nipple tag|24
play button|24
akg k-series headphones|24|k701
mitsukoshi (department store)|24
hands on another's knees|24
orange overalls|24
hand around waist|24
wi-fi symbol|24|wifi symbol
judge|24
treadmill|24
orange armor|24
holding nail|24
mid-autumn festival|24|zhongqiu jie
whipping|24
holding heart (organ)|24
lipstick mark on neck|24
blank page|24
military truck|24
oyster|24
vulcan salute|24
wooden pencil|24
equipment layout|24|weapon loadout
kokeshi|24
dishwashing|24
multicolored armor|24
politician|24|politicians
holding legwear|24
mobile|24
ai arctic warfare|24|ai aw|ai awf|ai awm|ai awp|ai aws|l96a1
museum|24
gakuseibou|24
spreading own anus|24
canadian flag|24
love train|24
striped scrunchie|24
inverted pentagram|24
cum on figure|24|semen on figure
cheetah tail|24
batter|24
people's republic of china flag|24|chinese flag|prc flag
triangle (instrument)|24
print tank top|24
over the mouth gag|24|over the mouth gagged
on rooftop|24
male harem|24|harem (male)|reverse harem
chinchilla ears|24
osechi|24
adjustable wrench|24
bren lmg|24
diamond print|24
magnolia|24
stielhandgranate|24
sewer grate|24
vaporwave|24
utnapishtim operator uniform (blue archive)|24|ark uniform (blue archive)
multiple dogs|24|pack of dogs
slime sex|24
mailman|24|letter carrier|mail carrier|postman
surgeonfish|24
gamecube|24
gantz suit|24
pikachu ears|24
vietnamese clothes|24
puritan collar|24
speech stab|24
chipmunk|24
chopping|24
bandaged torso|24
peaked lapels|24
food-themed hat|24
red tattoo|24
himation|24
socks over thighhighs|24
inside creature|24
striped bandeau|24
ink wash painting|24
spinning top|24|top (toy)
united states medal of honor|24
award ribbon|24
cumdrip onto panties|24
repair bucket|24
lion head (ornament)|24
first aid|24
gazelle ears|24|oryx ears
susuki grass|24
holding drawing|24|holding picture
cutting own hair|24
thour (meme)|24
peg leg|24|pegleg
chapter number|24
butterfly necklace|24
g-suit|24
splat bomb (splatoon)|24
mall|24
single handcuff|24
gauze on knee|24
towel rack|24
gavel|24
apple rabbit|24|apple bunny
alternate sleeve length|24
taut skirt|24
maple syrup|24
ze (phrase)|24
st. feles gakuen uniform|24
shitty t-shirt naval base|24
berserker armor|24
mosquito|24
catfish|24
no choker|24
fur gloves|24
pop-up headlights|24
washing vehicle|24|washing car|washing tank
b3 wingman|24
american football|24|football (american)
junk|24
abydos high school swimsuit|24
glowing feather|24
chicken costume|24
tsuzumi|24
in basket|24
aqua cardigan|24
gambol shroud|24
pantograph|24
gift card|24
thick lineart|24
kashima (kancolle) (cosplay)|24
eiserne jungfrau|24
kanchou|24|kancho
rainbow text|24
computer chip|24
familymart|24
lactating into container|24|lactating into bottle|lactating into bowl|lactating into cup
cake stand|24
holding ofuda|24
uncle and nephew|24
gold dress|24
healing|24
climbing ladder|24
shears|24
body exploration|24|exploration
cracked egg|24
gradient shirt|24
mg mg|24
shiitake|24
step-sisters|24
national verbena academy school uniform|24
key frame|24
ice cream on face|24
detached cape|24
bird hat|24
toaster|24
silver skin|24
pee in container|24
pink bandana|24
too many flowers|24
no armor|24
nightclub|24
smear frame|24
cuntboy with male|24
arena|24
right-hand drive|24
skirt around ankles|24
bras d'honneur|24|bicep slap
balkenkreuz|24
fur-trimmed pants|24
in crane game|24
insulated delivery bag|24
pringles can|24
snowman hair ornament|24
shiruko (food)|24|oshiruko (food)
small pupils|24
mole on leg|24
left-hand drive|24
blurry edges|24
command input|24
sidetail miku noodle stopper (meme)|24
group incest|24
euphemism|24|sexual euphemism
kiritanpo (food)|24
stomach day|24
tortoise|24
multicolored bra|24
wonderful rush|24
straw (stalk)|24
ferret girl|24
improvised umbrella|24
multiple hats|24
dream catcher|24
frappuccino|24
christmas star|24
tokarev tt-33|24|tt-33
walther ppk|24
cooperative grinding|24|double grinding
undone bikini|24
against rock|24
slavic clothes|24|slavic clothing
striped skin|24
feathered dragon|24
bound toes|24
amos' bow (genshin impact)|24
candy bar|24
footjob over clothes|24
usada pekora (cosplay)|24
uniform series (idolmaster)|24
unibrow|24
pile of corpses|24|corpse pile
salamander|24
holding sheet|24
capricorn (constellation)|24
kama (weapon)|24
mutual fingering|24
wrong hand|24|wrong hands
encasement|24
spade tattoo|24
flyer|24
yakisobapan|24
fn five-seven|24|five-seven (gun)
blister pack|24|pill packet
blue whale|24
imperium of man|24
mandrake|24
master and servant|24
stealth fellatio|24|hidden fellatio
jupiter symbol|24|jupiter sign
clima-tact|24
butterfly on nose|24
triangle background|24
cursed energy (jujutsu kaisen)|24
astral express (honkai: star rail)|24
heart pouch|24
pink leggings|24
scorpius (constellation)|24
waffen-ss|24|waffen ss
two-tone cloak|24
bald spot|24
triple amputee|24
orange tongue|24
cloud hair|24
dot pupils|24
oral sandwich|24|blue plate special (sex)
soil|24
checkered wall|24
colosseum|24|coliseum
equation|24
ironwork|24
double chin|24
pearl choker|24
food in ass|24
bad vulva|24
ornate weapon|24
fur-trimmed choker|24
kusarigama|24|chain sickle
embroidered panties|24
glowing hands|24
mark under eye|24
biohazard symbol|24|biological hazard symbol
tricycle|24
watermelon seeds|24
hostess|24
red visor|24
croupier|24
subscribestar logo|24
hooded pajamas|24
shirt down|24
gradient bikini|24
charles schulz (style)|24
honnoji academy uniform|24
tomoeda middle school uniform|24
hakugyokurou|24
swiss flag|24
orange tulip|24
virgo (constellation)|24
uroko (pattern)|24
broken bottle|24
shotadom|24
foot bath|24
oversized zipper|24
snow leopard|24
censored profanity|24
holding kettle|24
prehistoric animal|24
aqua headband|24
awestruck|24
red lightsaber|24
silver hairband|24
uraeus|24
fishnet leotard|24
glass teapot|24
multicolored sweater|24
inazuma japan|24
buying condoms|24
stepping stones|24
brown camisole|24
hands on another's leg|24
panda print|24
bodystocking only|24
gehenna academy logo|24
coat lift|24
ink stamp|24
katsuyamamage|24
capsule corp|24
sweat stain|24
fake antennae|24
the end (phrase)|24|fin (phrase)
virtual reality|24
dress grab|24
rebreather|24
flower shop|24
cable tie|24|zip-tie
artificial flower|24
autofellatio|24|auto fellatio|licking own penis|sucking own penis
grumpy|24
dryad|24
iron bars|24
aoki ume (style)|24
liyue harbor|24
rifle cartridge|24
hololive summer 2022 swimsuit|24
brown sclera|24
life vest|24|life jacket
apple on head|24
dangling|24
pickle|24
on toilet|24
tokiwadai school swimsuit|24
black liquid|24
hand under shorts|24|hand in shorts
steel ball (jojo)|24|steel ball
tongue tattoo|24
pink bloomers|24
sagittarius (constellation)|24
ice cream cone spill|24
purple petals|24
top-load washing machine|24
subway station|24
covered fellatio|24
queen of hearts (playing card)|24|queen of hearts (card)
rocket ship|24|rocketship
webcam|24
angel statue|24
gold bar|24|gold bars|gold brick|gold bullion|gold ingot
nissan skyline gt-r|24
pleading eyes|24|puppy dog eyes
corrugated galvanized iron sheet|24|corrugated galvanised iron sheet|corrugated sheet metal
spreading|24
white chocolate|24
barre|24|ballet bar
vomiting rainbows|24|puking rainbows|rainbow barf|rainbow vomit
holding cleaver|24
competition|24|contest
floral dress|24
soviet flag|24
aks-74u|24
crab claw|24
see-through coat|24
diving helmet|24
standing double penetration|24
heart-shaped mouth|24
twirl baton|24
^q^|24|^p^
holding bow (ornament)|24
bear bag|24
penis under mask|24
yakumo yukari (cosplay)|24
bulges touching|24
whale shark|24|whaleshark
fennec fox|24
polka dot hair|24
statue of liberty|24
horn piercing|24
looking past viewer|24
boss fight|24
holoforce|24
fusion dance|24
poi (goldfish scoop)|24
sitting on torii|24
egyptian art|24
404 logo (girls' frontline)|24|404 logo (girls frontline)
mixed maids|24
shadow puppet|24
ginkgo guild uniform|24
happy holidays|24
babylonia (fate/grand order)|24
sweater under shirt|24
miyamori school uniform|24
flat chastity cage|24
cat nose|24
nice nature (umamusume) (cosplay)|24
eyewear around neck|24
hebijo academy uniform|24
black haori|24
cooperative footjob|24|multiple footjob
courtroom|24
barmaid|24|bar maid
double-barreled shotgun|24
japan-korea yuri (meme)|24
nude modeling|24|nude model
gasp|24
on truck|24
sagiri (kancolle) (cosplay)|24
dilapidated|24
flags of all nations|24
squeeze bottle|24
binaural microphone|24
hexagram hair ornament|24
german army|24
tnt|24
marley military uniform|24
crying aqua (meme)|24
implied ejaculation|24
scorpio (symbol)|24
stuffed fox|24
yogurt|24|yoghurt
shoulder massage|24
white chemise|24
caption|24
april|24
dough|24
cigarette kiss|24
camel|24
window shutter|24
snake boy|24
wasabi|24
ravenclaw|24
pisces (constellation)|24
shiroshouzoku|24
trailer|24
german shepherd|24
duijin ruqun|24
white tiger print|24
momotsuki gakuen school uniform|24
desire driver|24
flight suit|24
transparent bag|24
panda tail|24
gold tiara|24
doghouse|24
earth federation space forces|24
butterfly hat ornament|24
fake transparency|24
black crown|24
whale girl|24
good fortune symbol|24
tsab naval military uniform|24
interlocked mars and venus symbols|24
tail masturbation|24
blue streaks|24
inflatable shark|24
print umbrella|24
cross-species cosplay|24
dressing room|24
3;|24
nose picking|24|picking nose
upright piano|24
gimp suit|24
flapper shirt|24
dustpan|24
iced tea|24
raccoon hood|24
mismatched socks|24
kodachi|24
tube socks|24
serving|24
bird nest|24
scale print|24
shared drink|24
creature as food|24|pokemon as food
aries (constellation)|24
holding hair ornament|24
polka dot apron|24
2024 pokemon teraleak|24
warehouse|24
silver background|24
hand on animal|24
horosho|24
pokemon battle|24
gemini (symbol)|24
rainbow skirt|24
cosmic heart compact|24
scraped knee|24|skinned knee
yellow brooch|24
prostate|24
tasmanian devil tail|24
3 3|24
thunder|24
opening eyes|24
brown outline|24
incoming call|24
two-sided capelet|24
majo shuukai de aimashou|24
semi truck|24
plant name|24
hip attack|24|buttattack
sega dreamcast|24|dreamcast
adhesive bra|24|stick-on bra
anpan|24
wasp|24|hornet
hair undone|24
startend (hololive)|24
otoshidama|24
obsidian slasher|24
dinner|24
year of the goat|24|year of the sheep
domination|24
bridgeless bra|24
hiroshimaben|24
manhole|24
spoken mars symbol|24
airplane wing|24
squeezing testicles|24|ball squeeze
sefirot|24|tree of life
tsukumihara academy uniform (fate/extra)|24
center cross lace|24
tilted hat|24
giraffe tail|24
cd player|24
zoo|24
coral hair ornament|24
human village (touhou)|24
foreground text|24
kiss chart|24|kiss!kiss!kiss!|kiss meme chart
tug|24
brown sports bra|24
sitting on log|24
wimple|24
orion (constellation)|24
paizuri day|24
vortex vanquisher (genshin impact)|24
shindouji school uniform|24
nail (hollow knight)|24
artist progress|24|progress
paneled background|24
automail|24
winged animal|24
wet shorts|24
raira academy school uniform|24|raira academy uniform
squid girl|24
no hands|24
boxing shorts|24
too many eyes|24
bib collar|24
two-sided sleeves|24
cucumber slice|24
mango|24
e-liter 4k (splatoon)|24
iwi tavor|24|imi tavor tar-21|tar-21
razor blade|24
shredded muscles|24
shuten douji (fate) (cosplay)|24
hands on own neck|24
slave brand|24
minecraft sword|24|diamond sword
ungagged|24
f-15 eagle|24|f-15j eagle
;||24
brown arm warmers|24
covered pectorals|24
moe2019|24
exercise machine|24
altar|24
royal navy|24
arabesque (pose)|24
gauze over eye|24
fender mustang|24
omnitrix|24
elpis flower|24
print hakama|24
hat basket|24
bookstore|24
frieren stuck in a mimic (meme)|24
ass worship|24
impasto|24
asacoco|24
mora (genshin impact)|24
mikan box|24
extreme gaping|24
stuffed pig|24
subdermal port|24|port in body
removing pasties|24
ermine|24
hip hop|24
cinnamiku hairstyle|24
dress flip|24
smelling armpit|24
shaka sign|24|call me hand|hand phone
heart sticker|24
gibson sg|24|sg
tail belt|24
apple print|24
dartboard|24
premature ejaculation|24
stuffed dragon|24
lily print|24
cantaloupe|24|muskmelon
konpaku youmu (cosplay)|24
energy shield|24|holographic shield
medical examination|24
karakusa (pattern)|24
around corner|24
clover earrings|24
aqua sash|24
sai (weapon)|24
single letter|24
adapted object|24
gargoyle|24
jacket grab|24
ukrainian flag|24
medicine bottle|24
ice shard|24
riot shield|24
pig nose|24
splat dualies (splatoon)|24
american football (object)|24|football (object) (american)
venus flytrap|24
skiing|24
orange pajamas|24
bad gun anatomy|24
jammers|23
nose shade|23
telnyashka|23
construction|23
circus|23
argyle shirt|23
tachihanabishi|23
december|23
white lips|23|white lipstick
premier ball|23
holding pitchfork|23
striped sports bra|23
day and night|23
tiger ii|23|panzer vi ausf b tiger ii|pzkpfw vi ausf b tiger ii
warming hands|23
mushroom girl|23
staple|23
blender (object)|23
supreme (brand)|23
jingle bell earrings|23
pillbug|23
2nd popularity poll (boku no hero academia)|23
mushroom print|23
spring rider|23
goron|23
towel on legs|23
cat earrings|23
uohhhhhhhhh! (meme)|23
paparazzi|23
aquarius (constellation)|23
action figure|23
santa capelet|23
mouth focus|23
packet|23
blade to throat|23|knife to throat
rowan|23
vault suit|23
tiktok logo|23
hands on own leg|23
party horn|23|party blower
twi'lek|23
see-through dress layer|23
char-siu|23
pushing face|23
kunugigaoka middle school uniform|23
red-crowned crane|23
headwear writing|23
pedestrian bridge|23
grey hood|23
deltoids|23
bee wings|23
hair rollers|23|curlers
purple mask|23
beard over mouth|23
pterosaur|23|pteranodon|pterodactyl
grape print|23
leather shorts|23
hollow body|23
necrophilia|23
panda hat|23
unaware|23
lace-trimmed capelet|23
karaginu mo|23
puffy dress|23
pokemon rgby (style)|23
rem (re:zero) (cosplay)|23
object behind ear|23|behind ear
dress in mouth|23
leather vest|23
laundry pole|23
squid hat|23
duck innertube|23
company logo|23
sitting on arm|23
ribbon-trimmed kimono|23
november|23
electric kettle|23
katori (kancolle) (cosplay)|23
coconut cup|23
pedestal|23
october|23
time lapse|23
metal eyepatch|23
lion costume|23
trim marks|23|crop marks
hopping|23
game boy color|23|gameboy color
stag beetle|23
moai|23
master dojo uniform|23
high school girls posing for google street view (meme)|23
maboroshi no ginzuishou|23
fatal fury cap|23
star panties|23
wet fundoshi|23
quilted jacket|23
minoseki gakuin uniform|23
nose pads|23
garden of the sun|23
ribbon as bra|23|ribbon bra
invisible wall|23
playing with hair|23
polka dot innertube|23
oval image|23
fig sign|23|dulya|fig gesture|hand fig|mano fico
animal on back|23
afterburner|23
wet thighhighs|23
purple eyeliner|23
grimace shake (meme)|23
blu-ray cover|23
multicolored cloak|23
planted knife|23
motteke! serafuku|23|motekke! serafuku
hacksaw|23
convention|23
unlikely accident|23
floorplan|23
asics|23
shipping (fandom)|23|relationshipping
winged bag|23|winged backpack
nissin donbei|23|donbee (food)
turning page|23
lipstick mark on stomach|23
buddhism|23
arius squad (blue archive)|23
n-zap (splatoon)|23
digital hazard|23
cum in footwear|23|cum in shoe
cum in throat|23
argyle scarf|23
bubble wand|23
dots|23
camisole pull|23
digimoji|23
cat stretch|23
taut sweater|23
orange male underwear|23|orange underwear (male)
rinnegan|23
scoreboard|23
ring (sonic)|23
ferris wheel interior|23
holding scalpel|23
transit bus|23
lip ring|23
bokutachi wa hitotsu no hikari|23
business card|23
face in shadow|23
mole on back|23
cancer (symbol)|23
farmer|23
brown rose|23
lounging|23
unworn hairclip|23|hairclip removed
raised inner eyebrows|23
green shawl|23
breast drop|23
yuzu bath|23
urethral beads|23
clematis (flower)|23
lipstick mark on ass|23
quarter rest|23|crotchet rest
kotori photobomb|23
plastic wrap|23|saran wrap
snowboarding|23
polka dot shorts|23
tuba|23
1960s (style)|23|60's|60s
hands on another's arm|23
harukawa moe (style)|23
convenient head|23
gladiator|23|gladiatrix
fairy (girls' frontline)|23|fairy (girls frontline)
umaibou|23
sequins|23
flying boat|23
spiked wings|23
baggy socks|23
super saiyan rose|23
looking at creature|23
golden egg (splatoon)|23
kamura (armor)|23
purple pasties|23
too much food|23
biting another's hand|23|hand bite
hell|23
meal|23
serval|23
crotch strap|23
kimono on shoulders|23
mushroom cloud|23
extreme dangling|23
green mask|23
bumping|23
gambling|23
bad reflection|23
lekku (anatomy)|23
vernier thrusters|23
walfie (style)|23
blue hanfu|23
harmonica|23
marble (stone)|23|marble (material)
double cheek kiss|23
omega symbol|23
bobby pin|23
toyota sprinter trueno|23|toyota ae85|toyota ae86|toyota corolla levin
diamond facial mark|23
character hat|23
green corset|23
layer cake|23|layered cake
sitting split|23|middle split
reverse nursing fingering|23
stg44|23|mp 44|stg 44
crescent halo|23
tied sweater|23
yuanlingpao|23
indonesian high school uniform|23
aquarius (symbol)|23
cardboard cutout|23
kerosene lamp|23
jamadhar|23|katar
chopsticks in mouth|23
single flame|23
medjed (fate) (cosplay)|23
neckerchief between breasts|23
implied erection|23
crest worm|23
horns through hood|23
aardwolf print|23
red snake|23
marigold|23
red serafuku|23
princess peach (cosplay)|23
cat ornament|23
holding sickle|23
howling|23
hotel|23
smash ball|23
roulette|23
broken cup|23
jungle gym|23
rabbit ear legwear|23|bunny band legwear|bunny ear legwear
hatsuyume|23
bimbofication|23
eyes out of frame|23
beaten|23
grey sash|23
kiki (majo no takkyuubin) (cosplay)|23
mizuna girls' academy school uniform|23
back peek|23
licking cum|23|cum lick|cum licking
black wetsuit|23
pitfall|23
blue moon|23
shadaloo dolls|23
restraints|23
cirno (cosplay)|23
lichtenberg figure|23
camisole over clothes|23
plant monster|23
black rock shooter (character) (cosplay)|23
moose tail|23
orbital path|23
stormtrooper|23
spread anus under clothes|23
bridge piercing|23
elephant ears|23
dripping eye|23
mars (planet)|23
veil lift|23
hands on penis|23
kujo jotaro (cosplay)|23
wooden shield|23
holding another's thighs|23
welrod|23|welrod mk2
changmingsuo|23
stuffed mouse|23
alternate element|23|alternative element
luchador mask|23
lace-trimmed kimono|23
watermelon beachball|23|watermelon beach ball
forced lactation|23
serving dome|23|cloche (tableware)
quality|23|yashigani
frilled nightgown|23
burmecian|23
polygamy|23
jiaoling ruqun|23
slap mark on face|23|face slap mark
bird costume|23
chiaroscuro|23
bloody wings|23|blood on wings
balancing on head|23
chocolate covered|23
bulge lift|23
label|23
face jewel|23
moomoo milk|23
skirt grab|23
o-ring legwear|23
cowl|23
blue swim trunks|23
coughing blood|23
bearhug|23
earflap beanie|23
horizontal-striped clothes|23
foot massage|23
title page|23
transforming clothes|23
shuttlecock|23|birdie (badminton)
bikini bridge|23
march|23
edging underwear|23
russo-ukrainian war|23
rowing|23
good breasts day|23
shinto|23
shawl lapels|23
repeating crossbow|23
moriya shrine|23
pouncing|23
lace-trimmed eyepatch|23
dezombification|23
smelling underwear|23|panty sniffing|underwear sniffing
zebra|23
heart arrow|23
medical scrubs|23
pinstripe hat|23
neco spirit|23
wilted flower|23
superhero landing|23|three-point landing
h&k mp5k|23|mp5k
imminent cunnilingus|23
poem|23
alarm siren|23
black tunic|23
skull head|23|skeletal head
plaid neckerchief|23
clitoris tweak|23|clit tweak
jack-o'-lantern hat ornament|23
archer (fate) (cosplay)|23
idol heroes (idolmaster)|23
cum in bowl|23
hanging food|23
koa (phrase)|23
self character print|23
holding sandals|23
kissing head|23|head kiss
mystic eyes|23
hand guard|23
pouring onto another|23
ribbon-trimmed swimsuit|23
creepy eyes|23
implied vibrator|23
color wheel challenge|23
sugar bowl|23
group pose|23
fan speaking|23
vertical-striped sweater|23
apron tug|23
shampoo hat|23
post and rail fence|23
oarfish|23
chanchanko (clothes)|23
multi-lane road|23
low drills|23
latex panties|23
skipping|23
long-tailed tit|23
security camera|23|cctv|surveillance camera
autocannon|23
runway|23
after insertion|23
honeypot|23
price list|23
sign language|23
vent (object)|23
finger cots|23|finger covers
hands on eyewear|23
flamenco dress|23
fruit basket|23
kissing nose|23|nose kiss
tank interior|23
white bonnet|23
juggling club|23
g-spot stimulation|23
dildo harness|23
sanitized (splatoon)|23
em-2|23
pokemon card|23
animate object|23
forced perspective|23
pachinko|23
running towards viewer|23
hands clasped in delight|23
torn paper|23
leo (symbol)|23
metal wings|23
swimsuit costume|23
quilted clothes|23
fir tree|23
genius invokation tcg|23
swimsuit tug|23
moe2021|23
polka dot trim|23
aerokinesis|23|wind magic|wind manipulation
ryoubu torii|23
jet ski|23|jetski
youmu day|23
licking blade|23|blade licking|licking knife
fender musical instruments corporation|23
gibbous moon|23
panzerfaust|23
gold buckle|23
eye of providence|23|all-seeing eye|illuminati symbol
grey car|23|gray car
make a contract|23
on plate|23|girl on a plate
spread cleavage|23
chopped spring onion|23
sun-shaped pupils|23
stuffed duck|23
bokura no live kimi to no life|23
scar on chin|23
aqua border|23
mascot head|23
zwei association (identity) (project moon)|23
conjoined|23|siamese twins
octarian (enemy)|23
holding picture frame|23
purple bandana|23
female footjob|23
pov dating|23
held up|23
car crash|23
studio|23
skirt cutout|23
pillow fight|23
torn necktie|23|ripped necktie
broken moon|23
million dreams (idolmaster)|23|million dreams
monkey mask|23
zui zui dance|23
japanese saw|23
drumming|23
antelope horns|23
codpiece|23
red garter belt|23
glance|23
sunburn|23
nightshirt|23
glowing gem|23
effects pedal|23|guitar pedal
heart arms|23
unicorn horn|23
yurie mouth|23
qbz-95|23
face of the people who sank all their money into the fx (meme)|23|face of the people who sank all their money into the fx
seaside|23
glowing arm|23
crown print|23
meerkat tail|23
nanahyakuichi middle school uniform|23
barking|23
heavy splatling (splatoon)|23
switch|23
kakizome|23
recharging|23
penis sheath|23
chopstick rest|23
tamandua ears|23
menstruation|23
pullcart|23
argyle skirt|23
victory|23
grey shawl|23
ooarai volleyball uniform|23
taishou|23
kiryuuin satsuki (cosplay)|23
fuwapuchi|23
pink cat|23
video thumbnail|23
m1 garand|23
macaw|23
semi-circular eyewear|23|semicircular eyewear
rapeseed blossoms|23
brown male underwear|23|brown underwear (male)
charisma guard|23|charisma break (touhou)
biting hair|23
jet engine|23
goldfish print|23
toes up|23
scientific name|23
off-shoulder coat|23
grabbed breast over shoulder|23
picket fence|23
no animal ears|23
japanese cylindrical postbox|23
twinmyniad (fate)|23|twinmyniad
cupid|23
tickling pussy|23
genba neko (meme)|23
multicolored neckerchief|23
green light|23
shinra infantry uniform|23
dream believers|23
mole on chest|23
transverse flute|23|side-blown flute
licking stomach|23
team skull uniform|23
desert camouflage|23|choco-chip (camouflage)|desert pattern|three-color desert (camo)|tri-color desert
crisis moon compact|23
character select|23
m249 saw|23
apple juice|23
implied nudity|23
animal between breasts|23
koto (instrument)|23
illumination stars (idolmaster)|23|illumination stars
501st joint fighter wing|23
music box|23
harlequin|23
weather vane|23
crushed|23
red bandage|23
flower to mouth|23
revealing tanlines|23
group profile|23
mural|23
bandaged ankle|23
panties visible through clothes|23
sword in front of face|23
crotch stomping|23|crotch stomp
high-waist sideboob|23
floral print shirt|23
red stone of aja|23
order of the black knights uniform|23
clubroom|23
goshoguruma|23
reflective clothes|23
pov breasts|23
checkered jacket|23
artist glove|23|drawing glove
looking inside|23|looking in window
pushing down|23
sweden|23
navel insertion|23
cruiser|23
ganbare ganbare (itou life)|23
vasavi shakti (fate)|23|vasavi shakti
calculator|23
face shield|23
anal hook|23
kessoku band t-shirt|23
printer|23
sailing ship|23
algae|23
bongo cat (meme)|23|bongo cat
eevee ears|23
rebar|23
no anus|23
coffee grinder|23
garderobe uniform|23
sitting between lap|23
wing hug|23
blood on dress|23|bloody dress
elbowing|23
toe sucking|23
england|23
magic school uniform (mahou girls precure!)|23
reversible couple|23
playstation logo|23
pew|23
red pajamas|23
disheveled|23
mummification (bound)|23
broken helmet|23
rice (plant)|23
green tube top|23
lipstick mark on leg|23
self wedgie|23
peanut mouth|23
naked armor|23
gear print|23
rabbit earmuffs|23|bunny earmuffs
broken condom|23
explosion gag|23
quadruple wielding|23
ro-500 (kancolle) (cosplay)|23
tube top lift|23|tubetop lift
hamster costume|23
sweater vest lift|23
holding over opposite shoulder|23
mercury symbol|23|mercury sign
boys anti tank rifle|23
hilt|23
garnet rod|23|time staff
yonic symbol|23
milk churn|23|milk can
censored anus|23
x-shaped eyewear|23
fox costume|23|fox suit
pug|23
february|23
animegao|23
energy tank|23|e-can|e can|e-tank|e tank
orange clouds|23
narehate|23
ribbon-trimmed socks|23
lemon earrings|23
mongolian clothes|23
reverse paizuri|23
ancestor and descendant|23
playstation 3|23|ps3
luigi (cosplay)|23
s&w m&p|23
opposing sides|23|final fantasy pose
broken ground|23
enoshima junko (cosplay)|23
mexican standoff|23
evo grim|23
galactic empire (star wars)|23
iwatobi high school uniform|23
defy (girls' frontline)|23|defy (girls frontline)
hong meiling (cosplay)|23
battleship (eve online)|23
broom surfing|23|broomsurfing|standing on broom
cocking gun|23|racking slide
giving food|23
stuffed seal|23
holding cigarette pack|23|holding cigarette box
bluesky username|23
crystal necklace|23
holding hair tie|23
fiery ears|23
armored shoes|23
y shaped butt crack|23
magic circuit|23
haagen-dazs|23
see-through cape|23
sitting on fence|23
dildo reveal|23
spitting blood|23|blood spit
implied tail plug|23
bauxite|23
impossible jacket|23
rejected kiss|23|blocked kiss|blocking kiss|kiss attempt
january|23
food-themed pillow|23|food themed pillow
fujimaru ritsuka (female) (cosplay)|23
ouran high school uniform|23
pillow humping|23|pillow sex
nibbling|23
eavesdropping|23
evolution stone|23
sun earrings|23
ice bucket|23
dirty talk|23
diving regulator|23
aviator goggles|23
korekara no someday|23
cat paw|23
backflip|23
brown one-piece swimsuit|23|brown swimsuit
scallop|23
antelope ears|23
bent back|23
orange camisole|23
bedroll|23
lungmen dollar|23
finnish flag|23
blood writing|23
zipping|23
kneeing|23
seiou gakuen school uniform|23
food costume|23
speedo (company)|23
counting|23
fruit hair ornament|23
falling star|23
red winter federal academy logo|23
pixels|23
orca hair ornament|23
podium|23
mamianqun|23
zeus (inazuma eleven)|23
sleeping animal|23
bloody handprints|23
pink pillow|23
lotus print|23
finger to another's cheek|23
gangster|23
mechanical boots|23
freesia (flower)|23
step-brother and step-sister|23
no parking sign|23
purple leggings|23
novum chaldea|23
dynamax|23
cereal|23
moe2018|23
arondight (fate)|23|arondight
barred window|23
holding hairband|23
crystal shards|23|crystal shard
frilled corset|23
tic-tac-toe|23|tic tac toe
tying another's hair|23
key hair ornament|23
blonde facial hair|23
porsche 911|23
valve|23
steyr aug|23
you gonna get eaten|23
bonk|23
bandaid on foot|23
rakuyo (bloodborne)|23
woollen cap|23
swiss cheese|23
paintbrush hair ornament|23
arm on another's head|23
glasses day|23
sharing|23
black bulls (emblem)|23
clown mask|23
rapid punches|23
elevator door|23
blackberry (fruit)|23
fire helmet|23
delusion (genshin impact)|23
firing at viewer|23
rabbit bag|23|bunny backpack|bunny bag
wryyyyyyyyyyyyyyyyyyyy|23|/wry
bound knees|23
matching shanghai|23
sprout on head|23
gas can|23
toad (animal)|23
tri rod|23
see-through headwear|23
tnt block (minecraft)|23
sand writing|23
prefect team (blue archive)|23
middle part|23
clothes gag|23|clothes gagged
head mirror|23
spiral-only eyes|23
bt-42|23
elucidator|23
daito academy school uniform|23|daito academy uniform|daitou academy school uniform
ashiyu|23
libra (symbol)|23
javelin (spear)|23
squirting liquid|23
bedwetting|23
aether foundation uniform|23
shikai|23|shikai (bleach)
id photo|23
kashiwa mochi (food)|23
censer|23
pink corset|23
chevron (symbol)|23
arm mounted weapon|23
striped towel|23
see-through sports bra|23
cure black (cosplay)|23
pedophile|23
handheld electric fan|23|handheld fan
yellow bird|23
p-chan (p90)|23|p-chan (p-90)
bow swimsuit|23
netorase|23
tribadism through clothes|23|tribadism through clothing
spoon straw|23
politics|23
arrow cross|23|cross barby
axe kick|23
polished shoes|23
eyewear view|23
drakeposting (meme)|23|drakeposting
weapon formation|23
fur-trimmed bra|23
purple babydoll|23
shockwave|23|blast wave|blastwave|shock wave
triangle halo|23
false arm|23
team galactic uniform|23
yaoi (object)|23
overflowing|23
sitting on ball|23
aqua ascot|23
carrot pin|23
projector|23
umbrella octopus|23|dumbo octopus|flapjack octopus
drinking fountain|23|drinking water fountain
eighth rest|23|quaver rest
hand over heart|23|hands over heart
smelling ass|23|ass sniffing
feigning sleep|23|fake sleeping
safety razor|23
print camisole|23
acog|23
ankle gun|23
1-up mushroom|23
two soyjaks pointing (meme)|23
naked costume|23
recording studio|23
dark magician girl (cosplay)|23
white haori|23
apocalypse|23|apocalypse (event)|apocalyptic
mitsubishi motors|23
subsurface scattering|23
waist brooch|23
ear tufts|23
red bean paste|23|anko (food)|bean paste
green nipples|23
tank destroyer|23
domino high school uniform|23
pip boy|23
doormat|23
apron pull|23
insect hair ornament|23
totoro bus stop|23
piggy bank|23
scorpion girl|23
pikachu tail|23
autopaizuri|23
striped bodysuit|23
hot limit|23
jk gumi (nijisanji)|23
september|23
kira-kira sensation!|23
in bubble|23|inside bubble
fare gate|23
kimi to boku no mirai|23
broken egg|23
tank cupola|23
bandage on hair|23
card between fingers|23
electrostimulation|23
chest protector|23
energy arrow|23
floral border|23|flower border
mazda rx-7 fd|23
chihuahua|23
too many belts|23
putting on legwear|23
ballet boots|23
painttool sai|23
capsule|23
meandros border|23
blue track suit|23
silver choker|23
chain between breasts|23
heart tail duo|23
martini|23
mimicry (e.g.o)|23
covered armpit|23
mona (genshin impact) (cosplay)|23
holding nunchaku|23
vomiting cum|23|puking cum
kuroe shizuku (cosplay)|23
shooting star hair ornament|23
print towel|23
greco-roman architecture|23
used condom in clothes|23
star!! (idolmaster)|23|star!!
ribbon baton|23
s.w.a.t.|23|swat (police)
bandaid on clothes|23
official cosplay|23
cum swap|23|cumswap|snowballing
floor lamp|23
too many butterflies|23
frilled cape|23
yellow happi|23
z3 max schultz (kancolle) (cosplay)|23
stuffed wolf|23
roasting|23
blowing in ear|23
arm fins|23
white spider lily|23
cubicle|23
gunkanmaki|23
lat model (mikumikudance)|23|vocaloid (lat-type ver)
cat slippers|23
frog hat|23
plaid pillow|23
water wheel|23|watermill
tiptoe kiss|23
pearl clan outfit|23
lion hair|23
pikapikapop (idolmaster)|23|pikapikapop
clapperboard|23
nakabayashi yoshitaka's maid uniform|23
bloomers around one leg|23
flinch|23
gold headband|23
flower skirt|23
pointed footwear|23
scarf on head|23
team flare|23
against mirror|23
war fan|23
stuffed chicken|23
m1918 bar|23
caveman|23
kabedon on viewer|23
red carnation|23
cigarette holder|23
beyond the nobles (idolmaster)|23|beyond the nobles
animal legs|23
three of hearts|23
lace-trimmed camisole|23
retronia (fate)|23
gas station|23|petrol station
spread eagle position|23
pedestrian lights|23
lotus pod|23
cocoon|23
palace|23
shinsengumi (gintama)|23
muscular child|23|muscular female child|muscular loli|muscular male child|muscular shota
armored trooper|23
orange umbrella|23
soccer field|23
sapling|23
master crown|23
neck bobbles|23
pussy press|23
blueprint (medium)|23
palette knife|23
laser pointer projection|23
sari|23
coiled|23
m60 (machine gun)|23
too many rabbits|23|too many bunnies
raised fists|23
hose nozzle|23
yume no tobira|23
pencil mustache|23
gentiana (flower)|23
seraphim (one piece)|23
print vest|23
fox print|23
valkyrie (ensemble stars!)|23
konnyaku (food)|23|konjac (food)|konnyaku
ears back|23
fusion swords|23
ascii art|23|ascii
head on knees|23
aqua sarong|23
triceps|23
aircraft catapult|23
nail clippers|23
coaster|23
american football helmet|23
slimy|23
mikumo squad's uniform|23
zodiac wheel|23
innovators (gundam 00)|23
alice margatroid (cosplay)|23
cramped|23
protocol omega|23
f-14 tomcat|23
severed torso|23
pokestar studios|23
carving|23
dinosaur girl|23
nissan fairlady z|23
bra on head|23
sketching|23
purple wrist cuffs|23
ak-74m|23
high-cut armor (persona)|23
through ground|23|head in the ground
omocat (style)|23
torn tank top|23|ripped tank top
crowded|23
cafeteria|23
he wants to order (meme)|23|she wants to order (meme)
fetus|23
sports sunglasses|23
holding sewing needle|23
flare|23
quincy (bleach)|23
cellphone strap|23
jodhpurs|23
tohsaka rin (cosplay)|23
neck pillow|23
taurus (symbol)|23
kissuisou uniform|23
catheter|23|pee tube
unworn collar|23|collar removed
fur wrist cuffs|23
teitan high school uniform|23
waterpark|23
animal-shaped pillow|23|animal pillow
jerry can|23|jerrycan
yukikaze (kancolle) (cosplay)|23
spiral background|23|/spiralbg
removing sock|23
wheel o feet|23
pisces (symbol)|23
conifer|23
tickling breasts|23
seiyo academy school uniform|23|seiyo academy uniform
spiked bat|23
nameless axe-sword (fate)|23
aqua tongue|23
holding vial|23
countdown timer|23
octo shot (splatoon)|23|octoshot (splatoon)
alstroemeria (idolmaster)|23
splatoonification|23
borrowed weapon|23
water tank|23
clockshow|23
aozora middle school uniform|23
american flag pants|23
balloon animal|23
hadouken|23
go-kart|23|go kart
diagonal-striped skirt|23
swinging legs|23
white hanbok|23
dancer's costume (dq)|23
envy|23
barbarian|23
holding stomach|23
cat (nyanko daisensou)|23
upside-down kiss|23
radio tower|23
holding dumbbell|23
sexy no jutsu|23
shutter shades|23
ars almadel salomonis (fate)|23
footjob from behind|23
frilled bracelet|23
pink leg warmers|23
brown pupils|23
hara tetsuo (style)|23
box stack|23
marching|23
serval (kemono friends) (cosplay)|23
polka dot umbrella|23
negai wa itsuka asa wo koete (project sekai)|23|hope will someday go beyond the morning (project sekai)|someday this wish will transcend the morning sky (project sekai)
objection|23
licking navel|23|navel licking
moon uniform (houseki no kuni)|23
crotchless bikini|23
slurping|23
kafra uniform|23
snow sculpture|23
toy packaging|23
hands under legs|23
moped|23
bow print|23
applying bandages|23
thigh scrunchie|23
edamame|23
unbuttoned sleeves|23
two-tone neckerchief|23
patchouli knowledge (cosplay)|23
777 (nikke)|23
hand jewel|23
justice task force (blue archive)|23
caldari state (eve online)|23
folded braid|23
cabin|23
marriage certificate (object)|23
diamond necklace|23
capricorn (symbol)|23
sparkling sweat|23
dirty hands|23
wolf's gravestone (genshin impact)|23
fingerprint|23
achievement unlocked|23
normin (tales)|23
public bondage|23
venice|23|venezia
bat tattoo|23
stickam|23
branded|23
palette suit|23
after handjob|23
justitia (e.g.o)|23
pink slingshot swimsuit|23
navy cross|23
lace hairband|23
misty lake|23
glowing tail|23
lowered eyelids|23
bucket of chicken|23
too many hair ornaments|23|too many hairclips
smoothie|23
holding tripod|23
lace-up sleeves|23
dining room|23
jam (umamusume)|23
shedding|23|molting|moulting
kingdom of kazimierz logo|23
educational|23
receipt|23
crosscounter|23
broken screen|23
pactio|23
flight goggles|23
pokemon center|23
guillotine|23
sitting on hand|23
brown jumpsuit|23
chain bracelet|23
social network|23
hole in head|23
kisaki (blue archive) (cosplay)|23
blue overskirt|23
cz 75|23|cz-75|nz 75
m3 lee|23
glowing headgear|23
golden week|23
microphone wand|23
gummy bear|23
red headphones|23
knife in mouth|23
zinogre (armor)|23
ominous shadow|23
unraveling|23
oversized insect|23
2001|23
burger hair ornament|23
ultraviolet light|23
zongzi|23|chimaki
tasting plate|23
roubai academy school uniform (old)|23
crown earrings|23
katsudon (food)|23
ijimeka (meme)|23|ijimeka
helping|23
head tattoo|23
gradient bow|23
geo symbol (genshin impact)|23
hypnosis app|23
holding finger|23
writing on wall|23
kelp|23
ranoa magic academy school uniform|23
pink crown|23
scarf grab|23
thief|23
virgo (symbol)|23
skorpion vz. 61|23
cardigan partially removed|23
hands on own shoulders|23
tsuka-ito|23
swaddled|23
servant card (fate/grand order)|23
cloaca|23
fiat|23
carp|23
carry me|23|pick me up
tied beard|23
military jeep|23
christmas cake|23
black overskirt|23
block heels|23
pizza delivery|23
apple tree|23
false limb|23
retaining wall|23
storage room|23
sewer|23
sandwich cookie|23
core drill|23
shouryuuken|23|shoryuken
hazard stripes|23
sword between breasts|23
youkan (food)|23
no scarf|23
holding clover|23
vietnamese text|23|vietnamese
teri derp (meme)|23
sabotaged condom|23
apple core|23
stretched limb|23
miyoushe watermark|23
holding thermometer|23
sports panties|23
tarpaulin|23
mixing console|23
striped sash|23
dojo|23
quinzhee|23
belt bow|23
locked slide|23
adjusting headphones|23
mischievous straight uniform (blue archive)|23|aris (idol) (blue archive)|aru (idol) (blue archive)|hifumi (idol) (blue archive)|yuuka (idol) (blue archive)
solar panel|23
shichiten shichitou|23
alternate animal ears|23
pimp|23
zebra girl|23
theater seating|23
food on hair|23
lace garter belt|23
honda super cub|23
love ball|23|love love ball
love handles|23
remington arms|23
sagittarius (symbol)|23
king of spades|23
kokiri|23
head under another's clothes|23
hair dye|23
droid|23
lace-trimmed veil|23
lamia boy|23
zipper top|23
taser|23
vivid bad squad (project sekai)|23
shiny eyes|23
stroller|23
cross-laced leotard|23
ipod nano|23
armpit stubble|23
waltz (dance)|23
holding snowman|23
transparent innertube|23
furnace|23
slip showing|23
bougu|23|kendo armor
hand on mirror|23
no vest|23
biting own tail|23
bollard|23
sea urchin|23
innertube with ears|23
light-skinned palms|23
gradient footwear|23
skunk tail|23
seams|23
detached legs|23
soybean|23
can to cheek|23
heisei|23
tickling nipples|23
bousouzoku|23|bosozoku
burning clothes|23
holographic touchscreen|23
behind tree|23
prosthetic weapon|23
chamomile|23
myoudou gakuen high school uniform|23
requesting internal cumshot|23
cel rendering|23|cel shading (3d)
molotov cocktail|23
anvil|23
kv-2|23
frontbend|23
finch|23
leg focus|23
gym leader badge|23
striped innertube|23
ant girl|23
mega ring|23
segment display|23
aries (symbol)|23
deck chair|23
throwing person|23
heart ring top|23
revenge|23
moorish idol|23
great knife|23
karakura high school uniform|23
sneaking suit|23
range finder|23
mixed gender duel|23
vietnam war|23
chibi on shoulder|23
brushing|23
light-skinned soles|23
humagear headphones|23
reunion logo (arknights)|23
ueda masashi (style)|23
takemoto izumi (style)|23
castanets|23|castanet
anti-eyebrow piercing|23
void (guilty crown)|23
two-tone halo|23
three section staff|23|sanjiegun
asymmetrical skirt|23
frieren (cosplay)|23
rouge (makeup)|23
playstation 1|23|ps1|psx
wash cloth|23
thinking emoji|23
remington 870|23|m870
multishot rocket launcher|23
digital camera|23
cinnamon roll|23
cinq association (identity) (project moon)|23
wing censor|23|censor wings
onsen symbol|23|hot springs symbol
cracked mask|23
fanbox logo|23
extra teeth|23
giraffe girl|23
heart apron|23
target practice|23
zippo lighter|23
super famicom gamepad|23
vistamp|23
expedition uniform|23
unworn neckerchief|23|neckerchief removed
atlas academy school uniform|23|atlas academy uniform
breastless leotard|23
leaf wings|23
throwing poke ball|23
wilted ahoge|23
hot sauce|23
pink stripes|23
forehead flick|22|dekopin
cathead|22
no earrings|22
youkai watch (object)|22
red leggings|22
torn bow|22
areola piercing|22
baggy shorts|22
armadillo ears|22
man face|22
green hanfu|22
red lightning|22
koi ni naritai aquarium|22
skull and crossed swords|22
stalagmite|22
closing door|22
penis and testicles touching|22|testicles and penis touching
white coif|22
plaid hairband|22
horse mask|22
super saiyan god|22
link to the future (love live!)|22
cable hair|22|wire hair
novelty glasses|22|fancy glasses
dinosaur hood|22
ski pole|22
cum bath|22
doorbell|22
umeboshi|22
hover vehicle|22
gradient cape|22
pump|22
ballroom|22
adjusting bow|22
dropped food|22
chinchilla (animal)|22
mutsuki face (azur lane)|22
object in swimsuit|22
face in crotch|22
boku wa sonzai shiteinakatta|22
white streaks|22
ledge|22
london|22
bouncing hair|22
giant mushroom|22|oversized mushroom
herb bundle|22
6 9|22
hooded jumpsuit|22
asahigaoka school uniform|22
trust me (durarara!!)|22
penguin chick|22
buruma under skirt|22
florakinesis|22|plant magic|plant manipulation
paper background|22
hufflepuff|22
pom pom hat ornament|22
narcissism|22
type 89 i-gou|22
amarr empire (eve online)|22
refrigerator interior|22
gold anklet|22
skirt under kimono|22
twerking|22|twerk
bagel|22
counters (nikke)|22
f6 (osomatsu-san)|22
cocked eyebrow|22
kaneda shoutarou's bike|22
arm markings|22
shameimaru aya (cosplay)|22
chloroform|22
yellow male swimwear|22
kagamine len (cosplay)|22
no ahoge|22
flower-shaped hair|22|flower by hair|flower hair
tokyo skytree|22
karaoke box|22
urn|22
double-sided axe|22
samba|22
fallopian tubes|22|fallopian tube
unworn cardigan|22|cardigan removed
alzano school uniform|22
pretzel bikini|22
reality arc (sinoalice)|22
earplugs|22
youtube creator award|22|play button (object)
amatsukaze (kancolle) (cosplay)|22
bedside|22
skin suit (stellar blade)|22
artstation logo|22
pie in face|22|cake in face
pectoral pillow|22
argyle sweater vest|22
ten of hearts|22
holding trumpet|22
grappling hook|22
anchor tattoo|22
pure white memories (idolmaster)|22|pure white memories
legs behind head|22
image in thought bubble|22
shoebill|22
iceberg|22
outseal|22
palm-fist greeting|22
checkered apron|22
shaved body|22
mandragora|22
gawr gura (cosplay)|22
jason voorhees (cosplay)|22
inarizushi|22
yunjian|22|cloud collar
pushcart|22
666|22
used artificial vagina|22
cheetah girl|22
holotempus|22
hand mouth|22
cross (weapon)|22
red arm warmers|22
ko~n|22
dogpile|22|pile-up
hot drink|22
not present|22
living weapon|22
snail girl|22
side sitting split|22
bow button|22
avocado|22
winter gloves|22
gradient neckerchief|22
star rod|22
ptsd|22
sprite art|22
bread eating race|22|bread eating contest
green arm warmers|22
anglerfish costume|22
gold gloves|22
dualsense|22
excessive armpit hair|22
mimosa (flower)|22
file|22
listening|22
breast biting|22|boob chomp
yellow scales|22
eyewear switch|22|glasses switch
cure white (cosplay)|22
shirt aside|22
standing on three legs|22
geisha|22
puckered face|22
nail biting|22|nail bite
black tongue|22
boonie hat|22
control bar|22
food-themed hat ornament|22
wink star|22
attack trail|22
imminent bestiality|22
eye hair ornament|22
anal ball wear|22
loose bandages|22
masanori sato (style)|22
screen zoom|22
shed|22
scarf choker|22
entrails|22
single tooth|22
severed leg|22
chariot|22
lich|22
unwanted creampie|22
roman empire|22
holding id card|22
reporter|22
occult ball|22
father's day|22
rathalos (armor)|22
noble academy school uniform|22
b.a.b.e.l. uniform|22
inugami-ke no ichizoku pose|22
kirigaoka girls' academy school uniform|22
yuru-chara|22
asari (mass effect)|22
behelit|22
length markings|22
origami bird (honkai: star rail)|22
handcuff dangle|22
gold ribbon|22
kurokumo clan (identity) (project moon)|22
flower ring|22
pineapple print|22
wildwords (font)|22
muffled|22
mg34|22
buttoning|22
gardening shears|22|pruning shears
dragon radar|22
white loincloth|22
tri-stringer (splatoon)|22
walther p38|22
leaking|22
tights day|22
distortion (project moon)|22
reflex sight|22
tied dress|22
zunda mochi|22
turtleneck one-piece swimsuit|22
heart out of chest|22
space shuttle|22
hare hare yukai|22
healing animal|22
skunk ears|22
ss insignia|22
aqua collar|22
kimisaki school uniform|22
cafe maid (love live!)|22|cafe maid (love live)
object insertion from behind|22
chest on pillow|22
wooden stool|22
gith (d&d)|22
dogfight|22|dogfighting
cord pull|22
holding turret|22
palette hair ornament|22
lesbian flag|22
leg wings|22
yellow leaves|22
grabbing another's thighs|22
winged hair tie|22
single nipple piercing|22
yotsubato! pose|22
hand on blade|22
frilled pants|22
glue|22
lotus pedestal|22
checkered vest|22
mini cooper|22|austin mini
henohenomoheji|22
calves|22
single ankle cuff|22
red veil|22
winged hairband|22
cecilia flower (genshin impact)|22
shishimai|22
sea spray|22
on branch|22
argentina|22
team yell|22
sexting|22
long toes|22
noble phantasm (fate)|22
suppository|22
thighhigh gaiters|22
floating city|22
purple helmet|22
bandaged ear|22
finger touching|22
leggings pull|22
holding cue stick|22
m203|22
hood basket|22|in hood
bat earrings|22
crew cut|22
cygnus (constellation)|22
dodge (company)|22
colt single action army|22|colt saa
satin dress|22
instant ramen|22
terastallization|22|terastal
dark rhongomyniad (fate)|22|dark rhongomyniad
arm on thigh|22
guimpe|22
toy sword|22
grabbing own pectoral|22
bullet necklace|22
clothes only|22
looking at ass|22
unworn sarong|22|sarong removed
flower bikini|22
marine day|22
plug gag|22
tobacco|22
holding telescope|22
fake blood|22
two of spades|22
reverse prayer|22
boiling|22
erdtree (elden ring)|22
shiba koen middle school uniform|22
marshall amplification|22
paper cutout|22|paper cut-out
washing hands|22
striped bike shorts|22|striped spats
kantoku (style)|22
kriegsmarine|22
inkblot|22
ankle belt|22
frenulum piercing|22
jenga|22
prelati's spellbook|22
shikai no sumi kuchiru oto|22|what to raise
frost|22
legs on table|22
bowling|22
violin case|22
naranja academy (emblem)|22
dial|22
pumpkin on head|22
flower-trimmed dress|22
mexican clothes|22
holding miniperson|22
catcher (baseball)|22
wicker basket|22
wagnaria uniform|22
leather choker|22
two of hearts|22
a certain high school gym uniform|22
mechanical hair|22
hat bobbles|22
tera orb|22
donkey|22
white bustier|22
toyota supra|22
shaving cream|22
pencil as mustache|22|pencil on lips|pen on lips
knit sweater|22
shinjuku (tokyo)|22
petal print|22
chocolate on pussy|22
small head|22
polka dot kimono|22|polka dot yukata
moe2017|22
covering another's breasts|22
iguana|22|iguana (animal)
love wing bell|22
ice cream crepe|22
shinsengumi (fate)|22
fake ad|22
in cell|22
five of hearts|22
open cockpit|22
royal guard set (zelda)|22
front braid|22
kimono dress|22
jeweled crown|22
squeezing cheeks|22
shinjuku (fate/grand order)|22
kosode|22
lined paper|22
winchester model 1897|22
m16a2|22
le mans prototype|22
purikura|22
white gakuran|22
cinnamon stick|22
tears from one eye|22|crying with one eye
pink moon|22
ethereal (zenless zone zero)|22
scorpion tattoo|22
doqute stuffed doll|22
fire axe|22
mole on forehead|22
file cabinet|22|filing cabinet
wrist extended|22
planet earrings|22
dango hair ornament|22
hydra splatling (splatoon)|22
ear sex|22|ear fuck
akihabara (tokyo)|22
veiny testicles|22
kongou (kancolle) (cosplay)|22
middle eastern architecture|22|arabian architecture
s.m.s.|22
japanese white-eye|22
happy easter|22
shortcake|22
grey leggings|22
crown (symbol)|22
mega milk|22
wooden cup|22
republic of china flag|22|roc flag|taiwanese flag
large teddy bear|22
fake whiskers|22
holding belt|22
snubnosed revolver|22
sale|22
kankaku shadan|22
winged wand|22
ink on face|22
age conscious|22
leotard lift|22
looking at pectorals|22
crusader (tank)|22
can't show this (meme)|22
collared bodysuit|22
floating castle|22
flying car|22
bite mark on arm|22
train (clothing)|22
communism|22|communist
st. hilde academy of magic uniform|22
clamp (circle) (style)|22
argyle bow|22
megastructure|22
mixing|22
junkyard|22|landfill|scrapyard|wrecking yard
takenoko no sato|22
battle effectiveness award|22
chocolate on foot|22
anya (spy x family) (cosplay)|22
microscope|22
holding sandwich|22
bootjob|22
small dragon|22
headlight beam|22
sports bra pull|22
walkway|22
holding drawing tablet|22
waiting for kiss|22
food-themed hair|22
single leg warmer|22
lolibaba|22|paleololi
hinadan|22
too many scoops|22
floral print sleeves|22
aqua pubic hair|22
donbei kitsune udon|22
malasada|22
holding vase|22
arc reactor|22
holding paper airplane|22
lubrication|22
bunny headphones|22|rabbit headphones
futou|22
checkered panties|22
seishou middle school uniform|22
cum on gloves|22
barioth (armor)|22
sleeve tied shut|22
swordfish|22
hammerhead shark|22
humpback whale|22
ebony & ivory|22
dab (dance)|22
auction|22
fold-over collar|22
landing gear|22
singing! (k-on!)|22
kawashiro nitori (cosplay)|22
measuring cup|22
crystal flower|22
power drill|22
solar system|22
orange armband|22
lace dress|22
gibson flying v|22|flying v
cross pendant|22
glowing pupils|22
mian guan|22|mianguan
pleated pants|22
sleeping on desk|22
food truck|22|ice cream truck
claw mark|22
imminent netorare|22
twilight (e.g.o)|22
red fire|22
kinoko no yama|22
are you my master|22
grey umbrella|22
shiny pantyhose|22
plant wings|22
golf ball|22
napolitan|22
rhinoceros ears|22
finishing move|22
yellow suit|22
radar dish|22
bougainvillea (flower)|22
ganbaru pose|22
sleep talking|22
coin flip|22
yakult|22
spyglass|22
dragoon|22
on counter|22
mourning|22
kcco (girls' frontline)|22|kcco (girls frontline)
mugen gakuen school uniform|22
toy train|22
glass wall|22
felicia (darkstalkers) (cosplay)|22
steamroller|22|road roller
striped collar|22
room you can't get out of unless you x (meme)|22
komeiji koishi (cosplay)|22
mole on nose|22
blue lightsaber|22
chinese peony|22
meowing|22
tree print|22
pencil behind ear|22
gauze on face|22
unworn cloak|22|cloak removed
all-out attack|22|all out attack
looking at bulge|22
body bridge|22|back bridge|bridge pose
nagato yuki (cosplay)|22
jagdpanzer 38(t)|22|hetzer (tank)
bladder|22
ultramarines|22
holding manga|22
prisma illya (cosplay)|22
adjusting collar|22
f-22 raptor|22
volkswagen beetle|22|volkswagen type 1
sex doll|22
multiple halos|22
red clouds|22
osugaki|22
chullo|22
ei ei mun!|22
frozen lake|22
cat feet|22
double arm hug|22
the lovers (tarot)|22
snorkel in mouth|22
segway|22
holding own breasts|22
snowflake hat ornament|22
simulated bukkake|22
pamphlet|22
half-timbered|22
buttercup redraw challenge (meme)|22|buttercup redraw challenge
sand cat print|22
l'avenir academy school uniform|22|l'avenir academy uniform
jockey|22
mikumikudance|22|miku miku dance
emoji censor|22
striped choker|22
american flag neckwear|22
pink bandeau|22
holding ruler|22
gamecube controller|22
stuck in a box|22
star pin|22
hand in another's mouth|22
electronic cigarette|22|vape
scene fashion|22
stuffed horse|22
improvised weapon|22
glacier|22
squat (exercise)|22
hooded kimono|22
sheaf|22
lamellar armor|22
brushing another's teeth|22
stone tablet|22
grey tongue|22
ukraine|22
stuffed cow|22
cargo net|22
ghost earrings|22
holding boombox|22
wrapping|22
arms on head|22
gas|22
black rope|22
unworn bow|22|bow removed
bear position|22
water tower|22
stitching|22
daxiushan|22
capybara girl|22
guilty challenge (meme)|22
straw hats jolly roger|22
flower censor|22
feminization|22
taiko sticks|22
bowl stack|22
pinky to mouth|22
withered|22
sailor one-piece swimsuit|22
unworn hoodie|22|hoodie removed
purple tube top|22
aqua fur|22
bandaid on ear|22
soup ladle|22
black bonnet|22
legless amputee|22
hoverboard|22|hover board
kissing ear|22|ear kiss
mini shako cap|22
kyubey (cosplay)|22
arrow (jojo)|22|stand arrow
doll on head|22
stare down|22
nautilus (animal)|22
griddle|22
fake nose|22
thors military academy class vii uniform|22
striped wrist cuffs|22
chalkboard sign|22
cross-laced gloves|22
rocking horse|22
post guild war celebration|22
egg implantation|22
deck of cards|22|card deck
holding juice box|22
bruise on arm|22
clothes-dissolving potion|22
animal background|22
menstrual pad|22
soul patch|22
angelic angel|22
sour (taste)|22
hip flask|22
sitting on wall|22
see-through pants|22
komaniya express (genshin impact)|22
paladin|22
yellow tunic|22
clitoral stimulation through clothing|22
towel on arm|22
orange cloak|22
bus stop sign|22
yellow mittens|22
himedanshi|22
moe2015|22
print mask|22
between feet|22
model ship|22
dancing stars on me!|22
fubuki (kancolle) (cosplay)|22
omnic|22
drop trap|22|box trap
red pepper|22
meat day|22
king saw|22
cutlery|22
no nut november|22
snail shell|22
missing poster|22
clawed feet|22
bullet earrings|22
sword in head|22
little lyrical|22
bandaid on breast|22
panther (tank)|22|panzerkampfwagen panther|panzer v panther|pzkpfw v panther
pendant earring|22
eating flower|22
leaning against motorcycle|22
grey pajamas|22
shanghai neckline|22
dashing|22
bite mark on thigh|22
foot wraps|22
male spitroast|22
slit throat|22
elden ring (object)|22
dog on head|22
photocopier|22|copier|copy machine
breast sucking through clothes|22
hand on sheath|22
cream on breasts|22
nose pinch|22
large belt|22
orange buruma|22
hidden blade (assassin's creed)|22
mobile armor|22
horn hair ornament|22
square eyes|22
phonecard|22
grey leg warmers|22
rolling sleeves up|22
ventilation shaft|22
the fool (tarot)|22
purple scales|22
floating hat|22
red suspenders|22
cross-laced pants|22
black snake|22
mustache print|22
snow shovel|22
crystal star (sailor moon)|22
sailor moon pose|22
musical note ornament|22
may|22
tetrapod|22
women's wallet|22
finger wagging|22
tadpole|22
expandable baton|22
crystallization|22
sidecar|22
pepper (spice)|22
hair wagging|22
northern ocean princess (cosplay)|22
golden hour|22
doukyo's|22
saigyouji yuyuko (cosplay)|22
holding pill|22
cutie panther|22
wax play|22
star of lakshmi|22
snow white (disney) (cosplay)|22
collision|22
death flag|22
fuuka academy school uniform|22|fuuka academy uniform
ribbon-trimmed underwear|22
seizon honnou valkyria (idolmaster)|22|seizon honnou valkyria
habataki academy school uniform|22|habataki academy uniform
black dog|22
pink streaks|22
frilled thigh strap|22
arm around leg|22
shikairo days|22
@ (symbol)|22
shapes|22
condom on nipples|22
scissors hair ornament|22
ntw-20|22
mute|22
ribbon-trimmed shorts|22
aqua tail|22
kitchen hood|22|exhaust hood
distracted boyfriend (meme)|22
scary sex|22
guy tired after sex (meme)|22
venus (planet)|22
r-301 carbine|22
grass skirt|22
ribbon bar|22
rolled up paper|22
the monkey|22
animal on chest|22
red prison magic school uniform|22
cum on headwear|22|cum on hat
kawasaki (company)|22
sheriff (western)|22
rescue|22
skirt in mouth|22
three of diamonds|22
pendulum clock|22
shirt rolled up|22
abdomen tail|22|insect tail
lap|22
takuan|22
lever|22
ecstasy|22
waking another|22
holding razor|22
latex pants|22
ribbon-trimmed hood|22
shouryouuma|22|spirit horse
shikairo days dance (meme)|22
on mecha|22
holding own leash|22
orange tunic|22
windshield|22
batman symbol|22
clothes on bed|22
standing on chair|22
pretty waitress (idolmaster)|22
animal-themed umbrella|22|animal themed umbrella
uchiha symbol|22
sailor mars (cosplay)|22
open magazine|22
kinniku buster|22
coelacanth|22
conical hat|22
channel (caststation) (style)|22
argyle footwear|22
l'antica (idolmaster)|22|l'antica
wasteland|22
double \n/|22
brown dog|22
throne room|22
cloud background|22
snowflake choker|22
nemes|22
humboldt penguin|22
soviet school uniform|22
impossible vest|22
cocked hammer|22
dotera (clothes)|22
shachihoko|22
fawn|22
fur-trimmed sweater|22
molten metal|22
nuclear weapon|22|atomic bomb|nuclear bomb|nuke
imminent vore|22
mermaid dress|22
palmar flexion|22
mouth beam|22
shared coat|22
fallen tree|22
dollhouse view|22
on banana|22|girl on banana
sturmgeschutz iii|22
tail around another's leg|22
team 7 (naruto)|22
tv show|22
>3<|22
growling|22
baby carrier|22
ganyu (genshin impact) (cosplay)|22
manila envelope|22
anal prolapse|22|rectal prolapse
z-move|22
pensive|22
two of diamonds|22
mole on areola|22
centipede girl|22
lotus root|22
sword mastery academy school uniform|22|sword mastery academy uniform
oda eiichirou (style)|22
single loose sock|22
saru (style)|22
hyena|22
striped cape|22
brown eyeshadow|22
minnie mouse ears|22
fn fnc|22
pinstripe thighhighs|22
bcy username|22
black facial hair|22
imminent breast grab|22
grey headband|22
trench|22|trenches
seafood|22
fan over face|22
blackletter|22
red circle|22
panther boy|22
hiking|22
princess leia (cosplay)|22
umbrella stand|22
wrist blades|22
fn scar 17|22
;/|22
blue gakuran|22
back ribbon|22
smith & wesson|22
wet jacket|22
gigantic testicles|22
matador|22
mizuno (brand)|22
katagiri senior high school uniform|22
homicipher text|22
peeing in cup|22
airplane arms|22|bu-n
gardevoir day|22
unworn headband|22|headband removed
pyroxene (blue archive)|22
indonesian flag|22
golden sword|22
circuit board print|22
private misaki high school uniform|22
mazda mx-5|22|eunos roadster|mazda miata
bernese mountain dog|22
performance juxtaposition|22
character snowman|22
holding feet|22
security guard|22
small testicles|22
mexican dress|22
moonlight greatsword|22|dark moon greatsword|holy moonlight sword
nero claudius (bride) (fate) (cosplay)|22
cut-here line|22|cutoff line
clover-shaped pupils|22
serving cart|22
removing hat|22
elbow spikes|22
submarine sandwich|22
audi|22
eclair (food)|22
see-through bridal gauntlets|22
m1 helmet|22
somersault|22
card holster|22
sprue|22
cross-laced jacket|22
splatter print|22
sticky|22
bandaid on ass|22
studs|22
rotting|22
playboy bunny swimsuit|22
boar ears|22
muchourin|22
mini chef hat|22
sunny day song|22
yukkuri abuse|22
plaid blanket|22
testicles on face|22|teabagging|teabagging (sexual)
carabiner|22
spiked|22
bug bite|22|mosquito bite
ave mujica (bang dream!)|22
roseate desire (e.g.o)|22
gecko|22
rocket punch|22
chonmage|22
blue nightgown|22
hanzou academy uniform|22
beach house|22
frilled innertube|22
script|22
himitsucalibur (fate)|22|himitsucalibur
mold camelot|22
milk tea|22
nintendo 64|22
multiple fusions|22
fish costume|22
girly running|22
coal|22
cardigan under jacket|22
stylized blood|22
modakawa dress|22
battlecruiser (eve online)|22
haki|22
kilt|22
tamandua tail|22
torn neckerchief|22|ripped neckerchief
no brand girls|22
holding with chopsticks|22
sea anemone|22|anemone (animal)
adrenaline!!!|22
staff (ff10)|22
combat ship (eve online)|22
model tank|22
kimi no kokoro wa kagayaiteru kai?|22
1999|22
page tear|22
bend|22
unworn apron|22|apron removed
cum on object|22
clothes shop|22|clothing store
arm out of frame|22
vertical-striped sports bra|22
honda civic|22
grabbing another's tail|22
azalea (flower)|22
adjusting bowtie|22
making faces|22
star and crescent|22
fork hair ornament|22
graviton beam emitter|22
akira movie poster|22
grey scales|22
collapsed|22
shepherd's crook|22
riding bird|22
himura kiseki (style)|22
united states marine corps|22
fishing lure|22
aqua apron|22
aqua outline|22
censored violence|22
abacus|22
face in hands|22
standing anilingus|22
cat on person|22
jellyfish girl|22
ame no kisaki academy school uniform|22|ame no kisaki academy uniform
celestial globe|22|celestial sphere
tall male|22
imminent hand holding|22
igloo|22
ball bra|22
blue rope|22
aqua capelet|22
hollow mouth|22
butterfly swords|22
tumblr logo|22
melon slice|22
ribbed tank top|22
floral print skirt|22
bodyguard|22
collared sweater|22
motion slit|22
qinghua (porcelain)|22
rhinoceros girl|22
horseshoe print|22
star-shaped food|22
aymr (fire emblem)|22
heart bikini|22
triple horizontal stripe|22
heart attack|22|cardiac arrest
holy ring|22
taped hands|22
gnome|22
on tree|22
sword of kusanagi|22
photographer|22
stable|22
supportasse|22
yuunagi middle school uniform|22
moe (phrase)|22
milkor mgl|22|m32|mgl-140
sumi-e|22
rickenbacker 4001|22
hair weapon|22
donkey ears|22
bottle between breasts|22
stitched eye|22
yellow visor|22
print capelet|22
boston terrier|22
crushed can|22
fox statue|22|inari statue
print bag|22|print backpack
eat me|22
red shrug|22
dumpster|22
xbox controller|22
kissing shoulder|22|shoulder kiss
hanging on|22
hands on stomach|22
cloud strife (cosplay)|22
palace of dragon (idolmaster)|22
paperwork|22
scout movement|22
holding bandages|22
gaia memory|22
print neckerchief|22
misplaced genitals|22
zener card|22
severed finger|22
arawi keiichi (style)|22
afterglow (bang dream!)|22
heaven|22
regal blue tang|22
shaving crotch|22|shaving pussy
accessory tan|22
blood sword|22
vietnam|22
bath of blood|22
splendor of tranquil waters (genshin impact)|22
blue unitard|22
vertical-striped pajamas|22
double finger heart|22
megurine luka (cosplay)|22
reindeer hood|22
rondel|22
rally car|22
daewoo k2|22
studded|22
chin piercing|22
sunburst iris|22
himekaji|22
miiverse yeah! (meme)|22
sweater under jacket|22
holding charm|22
siscon|22
hand on goggles|22
qi maid|22|chinese maid
ambulance|22
swimwear (module)|22
shorts lift|22
snake armband|22
bell tower|22
nissan skyline r34|22
broken umbrella|22
print male swimwear|22
simulated facial|22
shoulder angel|22
chinese empire|22
karuta (card game)|22
cat tower|22
morichika rinnosuke (cosplay)|22
rupee (zelda)|22|rupees
hitchhiking|22
shack|22
jikan sokougun|22
purple male underwear|22|purple underwear (male)
horizontal-striped bikini|22
asymmetrical shirt|22
sapporo beer|22
spiked shoes|22
yellow cat|22
hand to hand|22
ios (os)|22
sticker on leg|22
chinchilla girl|22
geometry|22
plague doctor|22
holding pinwheel|22
projectile cumdrip|22
sleeveless jumpsuit|22
type 97 chi-ha|22|type 97 chi ha
aa-12|22
facial recognition|22
gangsta hold|22|sideways gun
ginyu force pose|22
blood on shoes|22
highleg buruma|22
standing on another's head|22
mid-stride|22
food on legs|22
ribbed gloves|22
jewelry box|22
udder|22
fortress|22
handbell|22
mandalorian|22
soap dispenser|22
oshi-katsu|22
brown armor|22
matchbox|22
ursus empire logo|22
cum on tail|22
ash ketchum (cosplay)|22
piper perri surrounded (meme)|22|piper perri surrounded
dim sum|22
caved (touhou)|22|caved
boar hood|22
joui|22
lumine (genshin impact) (cosplay)|22
in pocket|22
gunshot wound|22
floating screen|22
adjusting mask|22
badger ears|22
bad face|22
rain poncho|22
thors military academy branch campus uniform|22
denim overalls|22
flaming head|22
forced partners|22|mutual rape
single leg bodysuit|22
yearning-mircalla (e.g.o)|22
baseball field|22
gat (hat)|22|gat
motivator (meme)|22
three monkeys|22|see no evil|three wise monkeys
black garter|22
slosher (splatoon)|22
phrygian cap|22
invincible candy|22
pink bandaid|22
winchester model 1887|22
tail under clothes|22
hug and suck|22
no print|22
bf 109|22
cupless babydoll|22
heart-shaped cake|22
huge clitoris|22
melodica|22
sega mega drive|22|sega genesis
king of hearts (playing card)|22|king of hearts (card)
figma|22
collared jumpsuit|22
chi-hatan (emblem)|22
bandage on leg|22
see-through shorts|22
holding another's wrists|22
reincarnation|22
animal balloon|22
biometal|22|livemetal
spiked cape|22
inverted cross earrings|22
drawing on fourth wall|22|painting on fourth wall|writing on fourth wall
earthworm|22
fairey swordfish|22
hair blush|22
orange robe|22
borrowed accessory|22
in bathtub|22
ship deck|22
pulling own ear|22|grabbing own ear
taking cover|22
japan air self-defense force|22|jasdf
radiator|22
cavalry|22
keikenchi (style)|22
holojustice|22
graph paper|22
diverdiva|22
kino makoto's school uniform|22
fate testarossa (cosplay)|22
sliced|22
blindfold slip|22
black track suit|22
numbered flag|22
indonesia|22
no neckwear|22
close game/offline (project sekai)|22
single bracer|22
sailor mercury (cosplay)|22
chase! (love live!)|22
tsuka (handle)|22
rabbit symbol|22|bunny symbol
monohoshizao|22
dentist|22
nintendo 64 controller|22
legs grab|22
blue santa costume|22
seascape|22
planted arrow|22
kitsune udon|22
miko embrace|22
too many chicks|22
nintendo switch pro controller|22
drawn heart|22
ninomae ina'nis (cosplay)|22
bleachers|22
agemasen! (meme)|22
hair tuft|22
checkered blanket|22
ass-to-ass penetration|22
bladed tonfa|22
kuromi (cosplay)|22
fur skirt|22
rider kick|22
cooperative buttjob|22|double buttjob|multiple buttjob
golden generation (umamusume)|22
tactical playboy bunny|22
oversized hat|22
tokkoufuku|22
freezer|22
osmanthus blade|22
bois de justice|22
kettenkrad|22|sdkfz 2
abduction|22
eevee tail|22
ghost in the shell lineup|22
hair straightener|22|straightening iron
type 100 smg|22
multiple animal ears|22
mixed martial arts|22|mma
plunger|22
progress bar|22
gingham skirt|22
x-ray film|22
nontraditional wedding dress|22
universe|22
luxiem|22
akira slide|22
puka puka|22
arrow hair ornament|22
bad apple!!|22|bad apple
mayonnaise bottle|22
paw print palms|22
detached horns|22
chocolate on legs|22
gold skin|22
paru paru|22
rapping|22
torn apron|22
wiping nose|22
mating (animal)|22
chinese knot border|22
shroud (sailing)|22
spider-man (cosplay)|22
kaomoji|22
yin yang earrings|22
binder clip|22
very big eyes|22
fanbook|22
carnivorous plant|22
field ration|22|mre|rations
ethyria|22
boc'z (umamusume)|22
ford mustang|22
backstage|22
doughnut hair ornament|22|donut hair ornament
sandbox|22
swimsuit over clothes|22
build driver|22
furry and animal|22
saliva on breasts|22
unworn earring|22|earring removed
tentacle around neck|22
feather-trimmed dress|22
destroyed|22
maximal|22
catcher's mask|22
fliegerhammer|22
humpty lock (shugo chara!)|22
t-34-85|22
dragon (arms)|22
photo bashing|22
hand gagged|22|hand gag|handgag
ke-ta (style)|22
hobble dress|22
honey dipper|22
ice flower|22
fourragere|22
chinese spoon|22
reverse princess carry|22
holding water|22|water in hands
spain|22
jack-o'-lantern head|22
dominator (gun)|22
rope necklace|22
peach blossom|22
luna blaster (splatoon)|22
partially open jacket|22
seal script|22
balmung (fate)|22|balmung (fate/apocrypha)
orange hood|22
torn hoodie|22|ripped hoodie
nipple hair|22
adobe photoshop|22
benelli m4|22|benelli m1014
hurdle|22
boko (girls und panzer) (cosplay)|22
sprain|22
magnetism|22
sea cucumber|22
toilet symbol|22
dojikko|22
hover hand|22
ta girls school uniform|22
ibaraki kasen (cosplay)|22
zebra tail|22
tensa zangetsu (bankai)|22
round bag|22
dribbling (basketball)|22
moriya suwako (cosplay)|22
double insertion|22
bowling pin|22
undone duijin|22
drying body|22
itabag|22
angry sex|22
fabarm fp6|22|fp-6
grabbing another's stomach|22|grabbing another's belly
ocean sunfish|22|mola (fish)|sunfish
hoof shoes|22
e-liter 3k (splatoon)|22
cropped arm|22
device|22
seggs (meme)|22
diagonal striped background|22
blood on armor|22
torn robe|22|ripped robe
vajra (object)|22
zhuang hat|22
denim vest|22
pink rope|22
arabic text|22|arabic
paris|22
polka dot sleeves|22
internet|22
umbrella riding|22
me!me!me! dance (meme)|22|hip sway dance|zero two dance
movie reference|22
brushing tail|22|tail brushing
triceratops|22
hip gear|22
kei car|21
leppa berry|21
construction worker|21
jitte|21|jutte
itano circus|21|macross missile massacre|missile defense|roboteching
fuwafuwa time|21
pinstripe camisole|21
kirino ranmaru (mixi max jeanne d'arc)|21
cosmic & funny (idolmaster)|21|cosmic & funny(idolmaster)
saturn symbol|21|saturn sign
nue|21
standing restraints|21
multicolored vest|21
holding saxophone|21
jack-in-the-box|21|jack in the box (toy)
holding tera orb|21
banbi|21
technology liberation alliance (identity) (project moon)|21
soot|21
pearl anklet|21
yellow crown|21
cross of prontera|21
removing coat|21
hummingbird|21
race flag|21
downcast eyes|21
hand on belt|21
cleaning windows|21
gotoh hitori (cosplay)|21
short socks|21
m134 minigun|21
individuals (idolmaster)|21|individuals
purple tulip|21
coat rack|21
twilight (spy x family) (cosplay)|21
uma summer (umamusume)|21
purple liquid|21
thighs together|21
strawberry plant|21
flamel symbol|21
fansub|21
dragonborn (d&d)|21
myoukou pose|21
panty gag|21|pantygag|panty gagged
mizuki yukikaze (cosplay)|21
flyswatter|21|fly swatter
uniform vest|21
namusanbou|21
dragon dildo|21
knee brace|21
cross cutout|21
squiggle eyes|21
florist|21
bra over clothes|21
two-sided hoodie|21
male swimwear pull|21
snake head tail|21
mori kei|21|mori girl
llama|21
indonesian clothes|21
australian flag|21
seven association (identity) (project moon)|21
padded cloak|21
2000|21
holding crystal|21
wavy sidelocks|21
oboe|21
broken door|21
pushpin|21
muscle envy|21
blood on flower|21
under bridge|21
slimification|21
walking bike|21
golden wings|21
bibi (love live!)|21
gladiolus|21
antlers through hood|21
jupiter (idolmaster)|21
twitch plays pokemon|21
yazawa nico (cosplay)|21
flandre day|21
mjolnir (marvel)|21
red claws|21
aneros|21
cherub|21
joint (drug)|21
kurokw (style)|21
hooded top|21
on piano|21
orange male swimwear|21
long torso|21
looking at watch|21
game boy advance sp|21|gameboy advance sp
bending|21
piercing hole|21
vortex|21
jukebox|21
yellow serafuku|21
conservatory|21
shibafu (glock23) (style)|21
italian flag print|21
cicada block (meme)|21|cicada block
belted skirt|21
blood on cheek|21
yamato (battleship)|21
500 dollar four foot tall mareep (meme)|21|500 dollar four foot tall mareep|ah yes me my girlfriend and her (meme)
zipper panties|21
queen of spades|21
structure|21
glass teacup|21
future style (module)|21
guilty gear strive x tower records|21
spear of cassius|21
red babydoll|21
metronome|21
head on another's stomach|21
crocodile boy|21
futakuchi-onna|21
taekwondo|21
five of spades|21
neck blush|21
removing bra under shirt|21
organ (instrument)|21
hakama pull|21
interrupted|21
spiked horns|21
character single|21
dogwood (flower)|21
thai school uniform|21
phantometal (paradox live)|21
message in a bottle|21
himematsu school uniform|21
box body|21
patriotism|21
pokemon ability|21
carrot slice|21
pixie (ff14)|21
see-through midriff|21
red innertube|21
squirrel boy|21
glass bowl|21
sideboob cutout|21
film reel|21
although she hurriedly put on clothes (meme)|21|although she hurriedly put on clothes
hero shot (splatoon 1)|21
gold panties|21
kirigami|21
striped cardigan|21
recruiters (disney)|21
arched window|21
object in panties|21
pink suit|21
work gloves|21
wet and messy|21
ots-14 groza|21
multiple style parody|21|style collage
imminent irrumatio|21
vibrator on clitoris|21
in pot|21
body control|21
judo|21
broken heart print|21
airsoft|21
palutena bow (kid icarus)|21
sega saturn|21
grapefruit|21
loincloth lift|21
food-themed bag|21
badminton|21
ootori gakuen school uniform|21
table knife|21
spotted tail|21
yakumo ran (cosplay)|21
utx school uniform|21
sv001 (metal slug)|21
string tie|21
underwear around one leg|21
bird of paradise flower|21|strelitzia (flower)
half-soles|21
puffy lips|21
holding rod|21
jika-tabi|21|tabi boots
button prompt|21
tinsel|21
escudo sword (rayearth)|21
gas cylinder|21
paw sleeves|21
moose antlers|21
trembling legs|21
tri drills|21
curling iron|21
camouflage scarf|21
katsu (food)|21
broken tooth|21|broken teeth
assisted masturbation|21
trumpet creeper|21
rhinoceros|21
yotsuboshi academy school uniform|21|yotsuboshi academy uniform
sushi geta|21
launching|21
pile of money|21
caladbolg (fate)|21|caladbolg
conveyor belt sushi|21
music s.t.a.r.t!!|21
sword earrings|21
pool party (league of legends)|21
kangaroo|21
yamaboshi private high school uniform|21
alternate eyewear|21|alternate glasses
slam|21
veiny neck|21
implied after fellatio|21
sword clash|21
suiten nikkou amaterasu yanoshisu ishi|21
latex skirt|21
siddham|21
gravure swimsuit (idolmaster)|21
strawberry syrup|21
unworn blazer|21|blazer removed
biting penis|21|penis bite|penis biting
splash-o-matic (splatoon)|21
disappear|21
purple bandeau|21
brown pajamas|21
yellow bandeau|21
acrylic stand (object)|21
panel gag|21
florida bikini|21
punched|21
hand in bikini|21
hydra|21
plasma|21
vertical-striped bow|21
vibrator bulge|21
alternate ears|21
baumkuchen|21
spanish flag|21
lilac|21
standing leg lock|21
gun in mouth|21
red bonnet|21
holding shoe|21
korea|21
genjiguruma|21
ice horns|21
cereal box|21
white negligee|21
gazelle horns|21
midriff tattoo|21
kaine (nier) (cosplay)|21
asymmetrical jacket|21
privacy screen|21
nintendo switch lite|21
canada|21
sugar (food)|21
youtube username|21
protractor|21
blue rose sword|21
asymmetrical eyes|21
prattkeeping (meme)|21|prattkeeping
united states air force|21
signal flag|21
set square|21
ear focus|21|ear|ears focus
border collie|21
wavy ends|21
boom microphone|21
unicycle|21
polishing|21
favonius sword (genshin impact)|21
peas|21
frilled bikini bottom|21
snow on body|21
gloved sleeves|21
colored armpit hair|21
raccoon hair ornament|21
chocolate print|21
yamaha trb|21
hands on own crotch|21
planted spear|21
shining|21
holding mistletoe|21
multi-strapped bra|21
flower dress|21
elbow cutout|21
centurion (tank)|21
aquila (symbol)|21
ruan|21
calling card|21
princess zelda (cosplay)|21
looking around|21
devil trigger|21
taut shorts|21
racism|21
tracen academy|21
blue pussy|21
crib|21
bamboo slips|21|bamboo scroll
guide|21
kessoku band logo|21
okawaii koto|21|how cute (kaguya-sama)
famicom gamepad|21
picture hat|21
international precure|21
takeout container|21
skydive|21
neptune symbol|21|neptune sign
dark cure (yes! precure 5)|21
torn hakama|21|ripped hakama
pequod (identity) (project moon)|21
paper boat|21
character sticker|21
mclaren|21
pressing button|21
full-body blush|21
satin bikini|21
cracked phone|21
azure (armor)|21
tamamo no mae (fate/extra) (cosplay)|21
multicolored umbrella|21
leg holster|21
rainbow wings|21
goodbye|21
ratite|21
mayan clothes|21
hand sonic|21
ilya kuvshinov (style)|21
webclap|21
orel cruise|21
unconventional vehicle|21
glowing armor|21
umesato middle school uniform|21
marine uniform (one piece)|21
sternritter|21
shinkansen|21
haraegushi|21
syringe gun|21
butterfly mask|21
the magician (tarot)|21
smelling feet|21|foot sniff
finger under clothes|21
plum|21
bat brooch|21
shimousa (fate/grand order)|21
skunk girl|21
the star (tarot)|21
british army|21
snowstorm|21
frilled sweater|21
wrist tattoo|21
small hands|21
necktie on head|21
chijo|21
flower underskirt|21
rpk-16|21
howa type 64|21
checkmark|21
gold border|21
kneeling on liquid|21
paradise lost (e.g.o)|21
dazzle paint|21
jellyfish hair ornament|21
poland|21
clay|21
navel peek|21
jack the ripper (fate/apocrypha) (cosplay)|21
artoria pendragon (swimsuit ruler) (fate) (cosplay)|21
dotted quarter note|21|dotted crotchet
juuban high school uniform|21
nantaimori|21|serving food on male
climbing tree|21
transparent footwear|21
cutting mat|21
licking leg|21|leg lick|leg licking
animal on leg|21
ski gear|21
ten of spades|21
paper balloon|21
fish grill|21
cat breakdancing (meme)|21|sims cat breakdance (meme)
dive! (love live!)|21
blood angels|21
pumpkin mask|21
arts shirt|21
1996|21
energy spear|21
falconry|21
immersed|21
steeple|21
cabbit|21
tail fondling|21
hand in mouth|21
p14 enfield|21
duck print|21
three of clubs|21
st bernard|21
mouse costume|21
birch tree|21
holding hands is lewd|21
cardigan on shoulders|21
colt 9mm smg|21|colt smg|ro635
cheek-to-breast|21
sun wukong (cosplay)|21
dance studio|21
lahti-saloranta m/26|21
carro armato p40|21
bikini bottom lift|21
multicolored scrunchie|21
monokini|21
veil over eyes|21
tying necktie|21|tying tie
liquid weapon|21
star map|21
holding jug|21
eggshell hat|21
drawstring bag|21
revice driver|21
curtain call challenge (meme)|21|curtain call challenge
sleeveless blazer|21
toaster oven|21
artoria pendragon (alter swimsuit rider) (fate) (cosplay)|21
bead curtain|21
luminous (madoka magica)|21
keshin (inazuma eleven)|21
kissing back|21|back kiss
turretless tank|21
gem (azur lane)|21
four of clubs|21
uva academy (emblem)|21
fruit sandwich|21
wooden tray|21
vending cart|21|food cart
chipped tooth|21
wing tattoo|21
tuxedo cat|21
tingtang gang (identity) (project moon)|21
naked bowtie|21
cockatoo|21
cd walkman|21|discman
dandelion clock|21
color-coded|21
adjusting shorts|21
gauze on arm|21
robe lift|21
baku (creature)|21
cat loaf|21
houkago climax girls (idolmaster)|21
torn umbrella|21
broken handcuffs|21
orange eyeliner|21
fan to mouth|21
spider boy|21
field cap|21|patrol cap
at knifepoint|21
exposed internal machinery|21
tenjou utena (cosplay)|21
head arms|21
fez hat|21
glass pen|21
seyana (meme)|21
feather sleeves|21
urban legend|21
photokinesis|21|light magic|light manipulation
dual arm cannons|21
green track suit|21
recorder case|21
in jar|21
sensory deprivation|21
ichigo daifuku|21|ichigodaifuku
goal|21
deku shield|21
cookbook|21
drinking blood|21
holding bandaid|21
shooting star (symbol)|21
hat writing|21
asparagus|21
snow on tree|21
mimikyu (cosplay)|21
blowing on food|21
woman yelling at cat (meme)|21|woman yelling at cat
holohoneygaoka high school uniform|21
mouth insertion|21
comb over|21
granblue fantasy (style)|21
inhaling|21
dodododo|21
zako (meme)|21
ear fondling|21
solemn lament (e.g.o)|21
takamachi nanoha (cosplay)|21
split-color clothes|21
oak leaf|21
the children (zettai karen children)|21
thunderseal|21
licking own nipple|21
male prostitution|21|prostitution (male)
glowing hot|21|glowing red|incandescence|red hot
moe2016|21
farming|21
x-cross (bdsm)|21
bag on head|21
vibrator on penis|21
grizzly win mag|21|grizzly mkv
flapping ears|21
zaisu|21|tatami chair
tadpole tail|21
trimmed tail|21
legskin|21
medicine box|21
brown helmet|21
caramel|21
running on liquid|21
musical staff print|21
open hatch|21
octobrush (splatoon)|21
white crown|21
unworn sleeves|21|detached sleeves removed|sleeves removed
kissing foot|21|foot kiss
may (pokemon) (cosplay)|21
white unitard|21
scottish fold|21
padisarah flower|21
workshop|21
patting back|21
camping chair|21
weapon on floor|21
grey tube top|21
bit (gundam)|21
balisong|21|butterfly knife|fan knife
yellow helmet|21
onion rings|21|onion ring
heraldry|21
bat tail|21
aperture science handheld portal device|21|portal gun
self-propelled artillery|21
eye drops|21|eyedrops
criss-cross strings|21
squash|21
themis legal academy school uniform|21
b-komachi (new)|21
jaguar|21
double bikini|21
sardine|21
asymmetrical eyewear|21
shoulder devil|21
leaf clothing|21
bugles (food)|21|tongari corn
ganbaruzoi|21
camouflage tank top|21
sock on penis|21|socks on cocks
wii u|21
kettle helm|21
panties under swimsuit|21
flower facial mark|21
agni gandiva|21
headache|21
see-through babydoll|21
item (toaru)|21
dilation belt|21
transform (pokemon)|21
seesaw|21|teeterboard|teeter-totter
argyle sleeves|21
persona (summon)|21
elephant tail|21
silver nails|21|silver fingernails
f6f hellcat|21
heart ornament|21
safe (container)|21
gauze on leg|21
ass lift|21
sailor moon narikiri bra set|21
scroll tube|21
misono gakuen school uniform|21
animal name|21
large feet|21
nagant m1895|21
scar across eyebrow|21
drop kick|21
eruption|21
holding veil|21
pen to mouth|21
anthurium|21
on weapon|21
monarch butterfly|21
cornflower|21
cookie cutter|21|cookie cutters
placemat|21
pov adoring|21
stomach (organ)|21
ricocheting|21
forced kiss|21
lightning background|21
aqua tank top|21
bound leg|21
chocolate milk|21
kongou pose|21
bathroom scale|21|bathroom scales
grey wolf|21
pink male underwear|21|pink underwear (male)
srw battle screen|21
graphics card|21|gpu|video card
argyle coat|21
9a-91|21
sad cat dance (meme)|21
laser rifle|21
pk academy school uniform|21
large cross|21
colombia pose (meme)|21|colombia pose
teeth print|21
metal hair tubes|21
red poncho|21
bloated|21
s4 uniform|21
seminar (blue archive)|21
edie crop hoodie|21
purple cat|21
loose pants|21
multiple wielding|21
broken leg|21
salmon (fish)|21
torn flag|21|tattered flag
deel|21
free hugs|21
ice cream scoop|21
denki anma|21
libeccio (kancolle) (cosplay)|21
unconventional guitar|21
finger writing|21
philippines|21
on top of pole|21
no-show socks|21
cutout below navel|21
penis chart|21
holding snack|21
chinese wedding|21
pov bullying|21
tamagokake gohan|21
intangible|21
my melody (cosplay)|21
chameleon girl|21
aquarius (zodiac)|21
cover them up slut (meme)|21
night clothes|21
brynhildr romantia|21
minecart|21
deep aqua mirror|21
greece|21
body modification|21
flanged mace|21
ranunculus|21
pause button|21
slam dunk (basketball)|21|dunking (basketball)
sinister|21
adjusting strap|21
heartless (kingdom hearts)|21
chest mouth|21
klee (genshin impact) (cosplay)|21
cross patty|21
spaghetti and meatballs|21
ak-15|21
sigil|21
bound feet|21
union jack print|21
cum on skirt|21
biscuit (bread)|21
gingham dress|21
feather-trimmed coat|21
bow camisole|21
cum on sheets|21
leaning on weapon|21
vertical-striped apron|21
money fan|21
sardegna empire (emblem)|21
ragequit|21|rage quit
goggles around breasts|21
quadcopter|21
kimoi girls (meme)|21|easy mode|kimoi girls
spiked thigh strap|21
capricorn (zodiac)|21
aries (zodiac)|21
open leotard|21
excalibur galatine (fate)|21|excalibur galantine|excalibur galatine
stick grenade|21
four of hearts|21
condom in hair|21
terrarium|21
montage|21
lace shirt|21
tail around waist|21
http status code|21
yamaha vino|21
star block|21
safeguard (blame!)|21
overwatch (logo)|21
sewing kit|21
seven of hearts|21
phalanx ciws|21
okapi ears|21
mixed limbs|21
hikikomori|21
slugcat|21
rainbow hair ornament|21
elasticity|21
excalibolg|21
kjerag logo|21
eremite (faction)|21
disembodied tongue|21|magic tongue
bruise on leg|21
kamchatka lily|21
polka dot pants|21
denial|21
panda boy|21
single eyebrow|21
akasha terminal|21
wrist wings|21
vichya dominion (emblem)|21
breathing tube|21
asanagi (style)|21
gemini (zodiac)|21|gemini
incoming letter|21
shouting with hands|21
open drawer|21
unworn male underwear|21|male underwear removed
biting arm|21
alternate uniform|21
photo shoot|21|photoshoot
minmatar republic (eve online)|21
zonai|21
mouthful mode|21
blue leg warmers|21
nipple flick|21
bulge peek|21
guzheng|21
stuffed reindeer|21
escape room|21
hand on own hat|21
stretcher|21
green bandeau|21
information sheet|21
mexican flag|21
bowgun|21
torn footwear|21
calico cat|21
ga rune pose|21
jaw|21
kalina (girls' frontline) (cosplay)|21
pet cone|21|dog cone|elizabethan collar
yato (fire emblem)|21
militaria (nikke)|21
horseback archery|21
chupacabra|21
speed limit sign|21
maruchan akai kitsune udon|21
frilled bowtie|21
stanchion|21
clawed boots|21
grenade pin in mouth|21
.52 gal (splatoon)|21
larva|21|grubs
zangetsu (shikai)|21
box on head|21
holding tool|21
zookeeper|21
honda motocompo|21|motocompo
fourth of july|21|independence day (usa)
open sign|21
dia de muertos|21|day of the dead (holiday)|dia de los muertos
mastectomy scar|21|top surgery scar
fundoshi pull|21
space marine|21
antler ribbon|21
bug spray|21
holding pan|21
grey tunic|21
toy robot|21
luftwaffe|21
kaga (kancolle) (cosplay)|21
heart-shaped cookie|21
pottery|21
twin-lens reflex camera|21|tlr camera
brown umbrella|21
wet pants|21
glider|21
ikari shinji (cosplay)|21
puma (brand)|21|puma ag
ofuro|21
blue garter straps|21
street snap|21
imminent fingering|21
green screen|21
falling money|21
christianity|21
chajinbou|21
tapestry|21
buffering|21
cradling head|21
not for sale|21
misty (pokemon) (cosplay)|21
crab girl|21
babydoll lift|21
kagemitsu g4|21
inconvenient tail|21
unworn shoe|21|shoe removed
shooting gallery|21
leaf skirt|21
spiral power|21
in sack|21|sackgirl
type 91 armor-piercing shell|21
temperature|21
gauna|21
holding dustpan|21
twiddling fingers|21
too many knives|21
yukianesa|21
birthday connection|21
bonfire (dark souls)|21
shendyt|21
diamond choker|21
argentinian flag|21
white facial hair|21
pretzel pose|21
biting tongue|21
pommel tassel|21
unbuttoned jacket|21
ribbon-trimmed vest|21
bag on lap|21
aqua bodysuit|21
family guy death pose (meme)|21
yatagarasu|21
yellow haori|21
leopard print bikini|21
kissing stomach|21|stomach kiss
bird hood|21
petroleum|21|crude oil
wet dream|21
shikoro|21
duffel jacket|21
booby trap|21
hyacinth|21
decorating|21
shining needle castle|21
extended upskirt|21
tied nipples|21
empty plate|21
closed lab coat|21|closed labcoat
pink jumpsuit|21
war flag|21
storm cloud|21
backdrop|21
gn drive|21
cup on head|21|glass on head
para para|21
latex bra|21
dvd (object)|21
stitched hand|21
american flag panties|21
claw hair clip|21
gloria (pokemon) (cosplay)|21
ciao churu|21
spirit (super smash bros.)|21
bow bloomers|21
fbi|21
heijou institute school uniform|21
2 fuel 4 ammo 11 steel|21
habanero pepper|21|habanero
dachshund|21
lacrosse stick|21
lantern earrings|21
sekai wo kakumei suru chikara wo|21
jack of spades|21
double entendre|21
raiden shogun (cosplay)|21
purple bridal gauntlets|21
areadbhar (fire emblem)|21
kirameki high school uniform|21
spoon hair ornament|21
axolotl girl|21
leo/need (project sekai)|21
nursing fingering|21
overshirt|21
subaru impreza|21
tan tan pou|21
lace-up thighhighs|21
neptune (planet)|21
ice pick|21
feast|21
duck hair ornament|21
no ai logo|21
collarbone piercing|21|clavicle piercing
smoke heart|21|heart of smoke
wrapped in blanket|21
medusa (rider) (fate) (cosplay)|21
high-speed train|21
testicles touching|21|balls touching
mechanical foot|21
incoming kick|21|kicking at viewer
kosei high school uniform|21
bikini bottom around leg|21
mushroom hair ornament|21
millennium ring|21
wedding cake|21
moe2020|21
red ocean|21
\(^o^)/|21|owata
white buruma|21
they're not panties|21
a-rise|21
fire elemental|21
animal earmuffs|21
reactive armor|21|era bricks|explosive reactive armor
sailor venus (cosplay)|21
rivals|21
superman logo|21
imminent fight|21
mustard bottle|21
mouth guard|21
looking through fingers|21
colt python|21
makarov pm|21
air current|21
chaperon hat|21
hex nail (e.g.o)|21
lobotomy corporation (identity) (project moon)|21
candy gore|21
grey mittens|21
blood sucking|21
d.va (overwatch) (cosplay)|21
shinji in a chair (meme)|21
bandeau lift|21
strappado|21
against pillar|21
wotagei|21
blue cat|21
holding coffee pot|21
pinstripe bow|21
insect on finger|21
face hug|21
h&k g36c|21
surgery|21
beyond the bluesky (idolmaster)|21
clear card|21
rabbit head|21|bunny head
pixel text|21
burst bomb (splatoon)|21
satin underwear|21
eientei|21
guard|21
brazilian miku (cosplay)|21
uranus symbol|21|uranus sign
orange innertube|21
referee|21
ninjutsu research club (blue archive)|21
orange shrug|21
frilled underwear|21
two-sided hood|21
cross ornament|21
looking at reflection|21
jewelpet (creature)|21
trailblazer's hat (honkai: star rail)|21
purple innertube|21
finland|21
yellow wrist cuffs|21
opening another's clothes|21
northern parliament (emblem)|21
fn f2000|21
holding digital media player|21
yakudo trio|21
carrot in pocket|21
monstera deliciosa|21
the empress (tarot)|21
anmitsu (dessert)|21
puttee|21
red leather|21
checkered sleeves|21
snowflake pendant|21
soldering iron|21
+ -|21
cpu|21
accidental kiss|21
attack ship (eve online)|21
strawberry background|21
black moon clan|21
jindai high school uniform|21
hands on own feet|21
luchador|21
glowing heart|21
torn mask|21
liquid dress|21
maggot|21|maggots
five of diamonds|21
trainer wants to battle|21
hunting|21
bikkuriman (style)|21
almond|21
pale eye|21
article|21
joint lock|21
incoming headpat|21
grey gemstone|21
dangling eye|21
hole in face|21
polka dot hoodie|21
lyra (constellation)|21
quarian|21
ptrd-41|21
ferret tail|21
finger cannon|21
blood on axe|21|bloody axe
neck brace|21
knee spikes|21
kiwi (bird)|21
st. louis (azur lane) (cosplay)|21
gold helmet|21
grabbing own hair|21
sketch inset|21
body chain|21
ears up|21
american flag tattoo|21
silver bracelet|21
yusuf dikec (meme)|21
imperial aquila|21
excavator|21
wisdom cube (azur lane)|21|mental cube (azur lane)
eye chart|21
crystal tail|21
fireman's carry|21|fireman carry|firemans carry|person over both shoulders
no penis|21
bong|21
leather bikini|21
breast massage|21
akademeia uniform|21
purple facial hair|21
starting brighty (idolmaster)|21|starting brighty
lap pov|21
wooden bathtub|21
clitoris chain|21
parade|21
kokorowatari|21
female protagonist (pokemon go) (cosplay)|21
tempura costume|21
1998|21
pepperbox revolver|21
spinning bird kick|21
wolf mask|21
bandaged knees|21
white facepaint|21
more more jump! (project sekai)|21
kaitou shinshi no harahara!? white day (project sekai)|21|a gentleman thief's white day?! (project sekai)|the gentleman thief's thrilling white day!? (project sekai)
techwear|21
intertwined fate|21
holding matchstick|21
layered swimsuit|21
alto saxophone|21
dieci association (identity) (project moon)|21
pov legs|21|pov feet
on liquid|21
cleaning weapon|21
beagle|21
brown leggings|21
hawaiian clothes|21
chuo academy school uniform|21|chuo academy uniform|chuuou academy school uniform
quick shirt|21
standard manufacturing dp-12|21
bird on leg|21
fireworks print|21
seppuku|21|harakiri
browning m1919|21
nonstandard furigana|21
male pregnancy|21|mpreg|pregnancy (male)
green car|21
horse print|21
footstool|21
cruiser (eve online)|21
gallente federation (eve online)|21
harpe (fate/grand order)|21
shaving another|21
ratline|21
mirko (cosplay)|21
butterfly girl|21
alphabet|21
staccato 2011|21
yamaha pacifica|21
panties around one finger|21
children's book|21
teddy (lingerie)|21
glowing crystal|21
sashimono|21
kanohi (bionicle)|21
sonic the hedgehog (cosplay)|21
mortar (weapon)|21
saucepan|21
backless bodysuit|21
renault|21
masturbating while watching|21
armlock|21
implied bestiality|21
flying squirrel|21
ultimate madoka (cosplay)|21|goddess madoka (cosplay)
blue undershirt|21
zoomer slang|21
starry skin|21|cosmic skin
weapon background|21
cheek tattoo|21
animal cutout|21
spider web tattoo|21
black nipples|21
oath of judah|21
platypus|21
cum on lips|21
colossus|21
chinese hat|21
newhalf with newhalf|21
statuette|21
biretta|21
polka dot footwear|21
idle animation|21
cancer (zodiac)|21
usui yoshito (style)|21
umbrella hair ornament|21
headband around neck|21
radio booth|21
mismatched irises|21|asymmetrical irises
convenient breasts|21
presenting tanlines|21
trypophobia|21
armbar|21
walnut|21|walnut (food)
shiranui kensetsu|21
holding eyepatch|21
mindflayer|21|illithid
holding cd|21
hong kong|21
green wrist cuffs|21
snowdrop (flower)|21
pixiv bottle (meme)|21
kakera|21
colophon|21
libra (zodiac)|21
potion (pokemon)|21
fur armlet|21
compass rose|21
anal cross-section|21
butterfly ring|21
mitsuketa keshiki tazusaete|21
morning wood|21
hand on knees|21
poses|21
juubako|21
candy print|21
micro uzi|21
thick tail|21
xtransceiver|21
tall hat|21
yeti (creature)|21
whammy bar|21
stilts|21
yoshi egg|21
leaning on animal|21
gold bowtie|21
blue apple|21
alternate tail|21
blanket veil|21
ears under headwear|21
untied ribbon|21
flower panties|21
sunagakure symbol|21
unworn armband|21|armband removed
person on shoulder|21
weapon between legs|21
furina (genshin impact) (cosplay)|21
pumpkin skirt|21
kanji focus|21
lace-trimmed leotard|21
holding compact|21
stomach ache|21
drawn horns|21
nijihub (meme)|21
forehead writing|21
dial television|21
wet bra|21
shopping district|21
carrier|21
froth|21
two-tone tank top|21
tokoyami towa (cosplay)|21
f-35 lightning ii|21
layered capelet|21
tsuganoki second junior high school uniform|21
m16a4|21
tsuki ga kirei desu ne (phrase)|21
snowquill set (zelda)|21
rugby ball|21
gotland (kancolle) (cosplay)|21
urethral fingering|21
tied skirt|21
punkish gothic (idolmaster)|21|punkish gothic
charro|21
drinking from condom|21
hat horns|21
pumpkin print|21
apollo chocolate|21
passport|21
unownglyphics|21
carnival|21
aqua sclera|21
wet bikini|21
mousse (food)|21
implied suicide|21
print leggings|21
finger on eyewear|21
quilt|21
bisexual flag|21
looking for glasses|21|megane megane
pink liquid|21
dorsiflexion (wrist)|21
strapless kimono|21
blue shrug|21
copyright logo|21
matchlock|21
covering another's crotch|21
poke ball insertion|21
heresy|21
raptor|21
shun goku satsu|21|instant hell murder|raging demon (street fighter)
nail polish brush|21
perfume (cosmetics)|21
iron maiden|21
transparent seat|21
sallet|21
muslim|21
duellist's cap (tier 6)|21
green slingshot swimsuit|21
gynecology chair|21|delivery table
pigeon pose|21
deadpan|21
three of spades|21
panorama|21
rear naked choke|21
oversized plant|21
clippers|21
cartoon wings|21
veiny crotch|21
republic of korea army|21
time patrol (dragon ball)|21
dummy|21
grey scrunchie|21
sparse ass hair|21
suzuya (kancolle) (cosplay)|21
strawberry pocky|21
skeletal tail|21
mechanical gloves|21
purple garter straps|21
queen of hearts (alice in wonderland) (cosplay)|21
asuna (blue archive) (cosplay)|21
film strip border|21
garrote|21|piano wire
cleric|21
takarazaki school uniform|21
shirttail|21
charisma establishment|21
kuudere|21
storm attacker|21
lacrosse|21
ray of grace|21
dynamax ball|21
good morning|21
chain blades|21
amanogawa high school uniform|21
underwater city|21
tug of war|21
beyond the vibes (idolmaster)|21|beyond the vibes
sunset nostalgie (idolmaster)|21|sunset nostalgie
poodle|21
pumpkin-shaped pants|21
holding shawl|21
unbirthing|21|unbirth
character balloon|21
star on cheek|21
siamese fighting fish|21|betta fish
planking|21
the moon (tarot)|21
dodgeball|21
pop-up book|21
two-tone umbrella|21
masturbation day|21
open happi|21
oyama mahiro (cosplay)|21
skinny jeans|21
half-split chopsticks|21
butterfly background|21
derringer|21
sawed-off shotgun|21
goku and vegeta in the rain (meme)|21
gingerbread house|21
unworn headphones|21
hot dog bun|21
step-brothers|21
character pin|21
waving hands|21
plaid kimono|21
black tabard|21
leather wrist straps|21
yokosuka girls marine high school swimsuit|21
spider gag|21
marnie (pokemon) (cosplay)|21
dog hat|21
stone pillar|21
glowing penis|21
namori (style)|21
donkey girl|21
stealth set (zelda)|21
record jacket|21
tent interior|21
nagashi soumen|21
villain pose|21
crumbling|21
leaning against vehicle|21
merchant|21|shopkeeper
field radio|21
red leg warmers|21
gunlance|21
beats by dr. dre|21
strawberry bra|21
elizabeth bathory (brave) (fate) (cosplay)|21
compass (instrument)|21
space sword|21
boxer|21
soejima shigenori (style)|21
hand in pantyhose|21
shocking party|21
towel slip|21
holding shaker|21
neck focus|21
single arm hug|21
ignite module|21
ultra beam|21
scout uniform|21
sand dune|21
australia|21
french army|21
holding planet|21
shigure (kancolle) (cosplay)|21
pyro symbol (genshin impact)|21
rice planting|21
character logo|21
old-fashioned doughnut|21
negative|21
origami family's elite guard uniform|21
leash in mouth|21
thumb in beltline|21
bird skull|21
tied drawstring|21
narwhal|21
open poke ball|21
chimerism|21
sleeping with eyes open|21
engineer|21
hide and seek|21
japari symbol print|21
wings through clothes|21
purple pansy|21
sode no shirayuki (shikai)|21
bugle|21
shocker (kamen rider)|21
announcement|21
rabbit on shoulder|21|bunny on shoulder
gasterblaster|21
tactical maid|21
tail around arm|21
in cauldron|21
military police|21
pitcher plant|21
dress straps|20
renaissance clothes|20
totem|20|totem pole
pyra (xenoblade) (cosplay)|20
production note|20
side-tie shorts|20
hollow (bleach)|20
playground equipment (kemono friends pavilion)|20
staff of the scarlet sands (genshin impact)|20
pringle duck|20|pringleduck
massage chair|20
wii u gamepad|20
infinity gauntlet|20
tenryuu (kancolle) (cosplay)|20
unbuttoned dress|20
smeared blood|20
confessional|20
new balance|20
bell pepper slice|20
red sheet|20
shoe box|20
attempted suicide|20
arch bridge|20
sword hilt|20
aran legwear|20
black negligee|20
bun (food)|20
nameplate|20
barber pole|20
picture book|20
licking another's lips|20
uneven footing|20
octopus hair ornament|20
hand in another's clothes|20
guitar strap|20
spoken sound effect|20
mitsubishi lancer evolution|20
stomach jewel|20
yoru (sword)|20
dirtbike|20
implied penetration|20
juuban elementary school uniform|20
clip studio paint|20
erection under towel|20
lego brick|20
marmyadose (fate)|20
tabasco|20
breeding mount|20
lotus position|20
panty tag|20
desert tech mdr|20
resurreccion|20
team aqua uniform|20
mirror selfie|20
ryuuguu komachi (idolmaster)|20|ryuuguu komachi
reversi|20|othello (game)
yamato (kancolle) (cosplay)|20
guardian chara|20
stutter|20
girdle|20
shijuuhatte|20
fiat 500|20
burning love (phrase)|20
hair belt|20
feather print|20
pussy juice in mouth|20
sheer gloves|20
the high priestess (tarot)|20
cradle|20
misaka mikoto (cosplay)|20
spoken flower|20
arcade (architecture)|20
stump cover|20
cotton ball|20
okamochi (container)|20
jackal|20
makima (chainsaw man) (cosplay)|20
friendship club (princess connect!)|20
saliva trail between teeth|20
inflatable flamingo|20
seeing stars|20|circling stars
lace-trimmed shorts|20
toyota 86|20
media player interface|20
iphone 11 pro|20
nambu type 14|20
rope gag|20
donburi|20
sailor jupiter (cosplay)|20
sound of a star (e.g.o)|20
spoken letter|20
alternate horns|20
solar term|20
self bondage|20
fur-trimmed panties|20
maclone|20
foot kabedon|20|leg kabedon
wandenreich|20
place name|20
strip mahjong|20
adjusting skirt|20
pink garter straps|20
too many bandaids|20
wo-class aircraft carrier (cosplay)|20|wo-class (kantai collection) (cosplay)
food dildo|20|candy dildo|fruit dildo|vegetable dildo
bismarck (coat of arms)|20
wheelie|20
horn lance|20
lace pantyhose|20
foam mustache|20|froth mustache
pilder|20
colored tears|20
sun hair ornament|20
union jack bikini|20
polka dot jacket|20
cum in eye|20
swedish text|20|swedish
tracen ondo (song)|20
head flag|20
finish line|20
babydoll t-shirt|20
tharja (fire emblem) (cosplay)|20
tape censor|20|censor tape
golf course|20
tractor|20
fukujinzuke|20
hayabusa (spacecraft)|20
chen (cosplay)|20
hagane vocaloid|20
sirius (azur lane) (cosplay)|20
hangover|20
black ears|20
super smash bros. logo|20
neon sign|20
afghan hound|20
no tattoo|20
bilibili logo|20
smack|20
gold one-piece swimsuit|20|gold swimsuit
silver necklace|20
umapyoi (phrase)|20
episode title|20
chevrolet corvette|20
grey veil|20
looking at pussy|20
osaka (city)|20
buri hamachi|20
r corp. (identity) (project moon)|20
is-2|20
strawberry tart|20
womb massage|20
dalmatian|20
sea lion|20
against locker|20
leg cast|20
spread nipple|20
ritual|20
shooting range|20
yellow slingshot swimsuit|20
harley quinn (cosplay)|20
whole note|20|semibreve
penis hug|20
chocolate on clothes|20
nonstop nut november|20
adjusting hair ornament|20
supermarine spitfire|20
bird pin|20
penis in glove|20
leo (zodiac)|20
paw up|20
husband and wives|20|husband and wife and wife
double driver|20
horizontal-striped sleeves|20
three-finger salute|20
sherlock holmes (cosplay)|20
makinami mari illustrious (cosplay)|20
wringing|20
pill on tongue|20
fat joke|20
robot sex|20
tracen ondo outfit (umamusume)|20
back slit|20
moon gate|20
anteater|20
bridal chest (fate)|20
predacon|20
platform truck|20
shoe print|20
powder puff|20
sybian|20
shima (pattern)|20
bladeless fan|20|dyson fan
painting toenails|20
frog raincoat|20
nipple sleeves|20|nipple sleeve
matsu symbol|20
border operator uniform (world trigger)|20
graph (object)|20
holding organ|20
striped capelet|20
illyasviel von einzbern (beast style) (cosplay)|20
extra tongue|20
taxidermy|20
infinite stratos academy school uniform|20|infinite stratos academy uniform
house of cards|20|card tower
family portrait|20
fukutaichou badge|20
see-through capelet|20
car keys|20
blind obsession (e.g.o)|20
death momoi (meme)|20
camel ears|20
spider web background|20
dual drum magazine|20
contest winner|20
chain whip|20
button up skirt|20
riot police|20
plain|20
green bird|20
brown bandana|20
apple peel|20
scorpio (zodiac)|20
epee|20
troll|20
cure black pose|20
roasted marshmallow|20
discord logo|20
storm drain|20
striped wristband|20
playstation symbols|20|playstation shapes
cleaning eyewear|20|cleaning glasses
implied netorare|20
sitting on drum|20
hostage|20
running blades|20
leotard tug|20
the sun (tarot)|20
skinsuit|20
flower swing|20
lying on animal|20
clasp|20
battlement|20
teddy bear hair ornament|20
sekibanki day|20
plectrum in mouth|20
list|20
checkered trim|20
constellation costume|20
purple nightgown|20
biting shoulder|20
crab hair ornament|20
blood on teeth|20|bloody teeth
religious offering|20
sheep hood|20
mamezara|20
materializing|20
finger ribbon|20
stuffed turtle|20
java sparrow|20
taurus (zodiac)|20
nissan gt-r|20
dithered background|20
the hanged man (tarot)|20
stargazy pie|20
metal gear (robot)|20
fox hood|20
aqua tunic|20
knee cutout|20
i think we're gonna have to kill this guy steven (meme)|20
tassets|20
pelican|20
compass uniform|20
riding boots|20
removing bandaid|20
kick scooter|20
gold bracer|20
justice (tarot)|20
frilled tube top|20
red bridal gauntlets|20
toilet seat|20
winged sword|20
racing colors|20
sitting on books|20
catwalk (walkway)|20
class card (prisma illya)|20
fish-shaped pupils|20
tonkatsu|20
standing on weapon|20
hand on headset|20
crayfish|20|crawdad|crawfish|mudbug
pisces (zodiac)|20
bubble filter|20
level 5 (toaru)|20
purple jumpsuit|20
telepathy|20
east germany|20|german democratic republic
rasengan|20
sagittarius (zodiac)|20
jelleton|20
naked hood|20
pharaoh|20
string in mouth|20
double ok sign|20
red aura|20
baseball base|20
tango|20
whisking|20
hex grid|20
fruit on liquid|20
refrigerator magnet|20|refrigerator magnets
obelisk|20
umbilical cord|20
hand saw|20
syringe holster|20
hamayumi (genshin impact)|20
torn skin|20
tatsuki (irodori) (style)|20
bait|20
thumbtack|20|thumbtacks
black vinegar middle school uniform|20
pee pad|20
offering leash|20
outstretched foot|20
yellow tang|20
project krone (idolmaster)|20|project krone
medium tank|20
detached ears|20
combat medic|20|military medic
death guard|20
planetarium|20
aerith gainsborough (cosplay)|20
obsydia (nijisanji)|20
rabbit charm|20|bunny keychain|rabbit keychain
chest fur|20
em wave change (mega man)|20
datehyogo|20
multicolored border|20
dental gag|20
sheeeh!|20
polka dot socks|20
spare tire|20
stoat girl|20
holding maracas|20
waist bag|20
hissing|20
dice earrings|20
hakka no togame (bankai)|20
butterfly over eye|20
peed self|20
robot fish|20
white fire|20
snake hood|20
penis face|20
mecha danshi|20
marriage certificate|20
slapping with penis|20
leopon (animal)|20
candy jar|20
unit patch|20
holding computer mouse|20|holding mouse (computer)
implied footjob|20
no toes|20
navel fingering|20|finger in another's navel
gift between breasts|20
hair behind eyewear|20
flower tact|20
zashiki-warashi|20
adjusting sock|20|adjusting socks
komeiji satori (cosplay)|20
hibikino high school uniform|20
cat o-ring|20
seven of diamonds|20
dearly stars (idolmaster)|20|dearly stars
mammoth|20
gumball machine|20
pop-up pirate|20
drill hand|20
white garter|20
sukiyaki|20
vsk-94|20
kissing leg|20|leg kiss
miao clothes|20|hmong clothes|miao dress
armadillo|20
umpire|20
sleeve pull|20
gourmet research society (blue archive)|20
kasugayama high school uniform|20
orihime (tanabata) (cosplay)|20
torn sports bra|20
lasso of truth|20
shell (company)|20|royal dutch shell
plant boy|20
robot bird|20|mechanical bird
holding candle stand|20
finnish army|20
terada tera (style)|20
adaptive combat rifle|20|bushmaster acr|magpul masada|masada acr|remington acr
boku no ashiato kimi no yukusaki (project sekai)|20|my footprints your destination (project sekai)|what lies behind what lies ahead (project sekai)
lobelia (flower)|20
long necktie|20
gokugetsu academy uniform|20
burger malfunction|20
shroud of martin|20
pride month|20
clothes iron|20
404|20
bending backward|20
partial bodysuit|20
leaf fan|20
floodlights|20
fed by viewer|20
slapping breasts|20
virgo (zodiac)|20
horn speaker|20
wing earrings|20
titan shifter scars|20
dead plants|20
sjms school uniform|20
yellow stripes|20
sakana~ (meme)|20
cum on testicles|20
r-99 smg|20
stone torii|20
loading icon|20
ink stain|20
double footjob|20
satori day|20
suspension bridge|20
autocunnilingus|20|auto cunnilingus|licking own pussy
star button|20
streaking|20
fujin yumi (fire emblem)|20
gradient text|20
caduceus|20
love potion|20
eye on hat|20
actor connection|20|actor allusion
cum on bed|20
frayed clothes|20
rubbing nose|20
square tattoo|20
bluesky logo|20
green streaks|20
on ladder|20
four eyes|20
tam (ragnarok online)|20
skull cup|20
purple leg warmers|20
pantyshot through reflection|20|pantyshot (reflection)
revealing swimsuit (dq)|20
oasis|20
brown bandeau|20
saber lily (cosplay)|20
gradient scarf|20
pipe bomb|20|pipebomb
blanket grab|20
karst|20
ryouran! victory road (love live!)|20|ryouran! victory road (love live)
against bookshelf|20
arrow through apple|20
sprite sheet|20|spritesheet
amano yoshitaka (style)|20
wheel of fortune (tarot)|20|the wheel of fortune (tarot)
rocket boots|20
sky surfing|20
head hold|20
fish bottle|20
dao|20
takahashi kazuki (style)|20
google maps|20
joy (pokemon) (cosplay)|20
gopnik|20
aozora jumping heart|20
collage background|20
checkered neckerchief|20
bomb item (touhou)|20
zooming out|20|zoom out
1997|20
skating rink|20
yubi yubi (inugami korone)|20
bowling alley|20
floppy sleeves|20
leglet|20
takahashi rumiko (style)|20
sky mirage|20
huffing|20
character chart|20
steel-toe boots|20
buttjob under clothes|20
sazae-san food gag (meme)|20
plaque|20
beak hold|20
gazelle tail|20|oryx tail
mythra (xenoblade) (cosplay)|20
disassembly|20
amazake (drink)|20
hikari (blue archive) (cosplay)|20
miyafuji yoshika (cosplay)|20
team rainbow rocket|20
microphone cord|20
aqua camisole|20
kraken|20
bevor|20
gas pump|20
drawn crown|20
hilda (pokemon) (cosplay)|20
k corp. (identity) (project moon)|20
chinese food|20
standing on shoulder|20
lightning bolt-shaped pupils|20
sliced meat|20
frigate (eve online)|20
lego minifig|20
double-sided polearm|20
multicolor-tinted eyewear|20
holding ear|20
eyebrows visible through mask|20
moose|20
ribbon legwear|20
grabbing another's wing|20
pumpkin hat ornament|20
blood on mask|20|bloody mask
bite mark on ass|20
purple mittens|20
mistsplitter reforged (genshin impact)|20
mascara wand|20
jidaigeki|20
kalar (race)|20|kalar (rance)
recruitment bag (arknights)|20
flower anklet|20
tyrfing (fire emblem)|20
hoshino ruby dance|20
seven of clubs|20
neopet (creature)|20
glasses with tear|20
glowing arrow|20
chinchilla tail|20
ardor blossom star (e.g.o)|20
super chat|20
color wheel|20
holding rag|20
springsuit|20
trap door|20|trapdoor
starfish bikini|20
silver armlet|20
chocolate icing|20
unworn wig|20|wig removed
zawa (onomatopoeia)|20
high schoolmate (idolmaster)|20
gessen academy uniform|20
land striker|20
roselia (bang dream!)|20
armored animal|20
jirou (ramen)|20
hair net|20
english flag|20
gradient pants|20
kirima syaro (cosplay)|20
koakuma (cosplay)|20
liquid-in-glass thermometer|20|mercury thermometer
hakuren|20
rickenbacker|20
natural sign|20
camelot (fate/grand order)|20
twitch username|20
delorean|20
five of clubs|20
raise buckle|20
lifestream|20
cursed spirit (jujutsu kaisen)|20
type-moon heroines|20
no image|20
thorn (elizabeth rose bloodflame)|20
holding banner|20
johnston (kancolle) (cosplay)|20
level up|20
black rabbit (animal)|20
argyle necktie|20
clutching head|20
at field|20
soumen|20
crop top lift|20
nausea|20
holding chair|20
the hermit (tarot)|20
hand on chair|20
do! do! do! (love live!)|20
deviruchi hat|20
colt 1851 navy|20
hand in another's pocket|20
moose girl|20
wet floor sign|20
keikyoku no machi wa doko e (project sekai)|20|mizu5|where does the path of thorns lead to? (project sekai)
sandstorm|20
death (tarot)|20
speedpaint|20
sarcophagus|20
dog shadow puppet|20
spoken venus symbol|20
tomoeda high school uniform|20
dorothea arnault (cosplay)|20
arquebus|20
lemur ears|20
glowing fist|20
yggdrasil (sao)|20
erection in panties|20
gas pump nozzle|20
wisteria print|20
atmospheric perspective|20
print bandana|20
canvas texture|20
recreational vehicle|20|rv|rv (vehicle)
oversized spoon|20
stadiometer|20|height rod
horizontal-striped sleeve cuffs|20
release celebration|20
tanning oil|20
frilled garter belt|20
fai chun|20
rex genome|20
fim-92 stinger|20
gold cape|20
snake on shoulder|20
monkey costume|20
zukyuun|20
atago (kancolle) (cosplay)|20
fou (fate) (cosplay)|20
love guitar rod|20
sexy guilty (idolmaster)|20|sexy guilty
iris libre (emblem)|20
operation crossroads|20
kafuu chino (cosplay)|20
orange moon|20
hair in another's mouth|20
simon (ttgl) (cosplay)|20
glowing nipples|20
hu tao (genshin impact) (cosplay)|20
tsukkomi|20
fluffy legwear|20
marehoshi academy school uniform|20
myouren temple|20
double popsicle|20
sothis (fire emblem) (cosplay)|20
dio brando (cosplay)|20
buchi holes|20
alternate eyebrows|20
under bed|20
louis vuitton (brand)|20
pussy sandwich|20
fuuma shuriken|20
serena (pokemon) (cosplay)|20
blue raincoat|20
tiramisu|20
stoned|20
nutcracker|20
ribboned xiao guan|20
imminent punch|20
surgical scissors|20
maintenance|20
mat play|20
renault ft|20|ft-17
mofumofuen (idolmaster)|20|mofumofuen
papillon (dog)|20
polka dot thighhighs|20
creator and creation|20
diamond-shaped brooch|20
moon reflection|20
eyewear pull|20
potato wedges|20
tomato costume|20
cradling phone|20
power tool|20
flamenco|20
curved horns|20
red (pokemon) (cosplay)|20
okita souji (koha-ace) (cosplay)|20
rock balancing|20
adjusting sleeves|20
doppel (madoka magica)|20
onigiri hair ornament|20
porcelain|20
book strap|20
drum bath|20
head rub|20
female fertilization|20
pure onepiece (idolmaster)|20
the emperor (tarot)|20
grater|20
pentagram necklace|20
book to mouth|20
plaid ascot|20
uranus (planet)|20
armor under clothes|20|clothes over armor
betrayal|20
acrobatics|20
rope train|20
narrative formation|20
coat stash|20
tasukete eirin|20|tasukete erin
tape recorder|20
tickling navel|20
stroking beard|20
bands|20
atlantis (fate/grand order)|20
wiggling|20
ice shaver|20
magitek armor|20
crotchless bloomers|20
mouth submerged|20
m87 black hole|20
orchestra|20
world map|20
atsuko's grin (meme)|20
block (mario)|20
light bulb hair ornament|20
hitbox|20|hit box
convenient hand|20
see-through apron|20
polaroid camera|20
tail removed|20
ii fuufu no hi|20
chouchin obake|20
ornamental weight|20
canoe|20
shi association (identity) (project moon)|20
chemicals|20
cutting out below the eyes is hot (meme)|20
whirlpool|20
m1 abrams|20
steyr iws 2000|20
red facial hair|20
skull ring|20
body soaping|20
crux (constellation)|20
blur layer|20
akabeko|20
simple fish|20
panty bulge|20
wooden beam|20
multicolored gemstone|20
purple moon|20
clone trooper|20
esports|20|e-sports
tearing paper|20
monobloc (chair)|20
amber (gemstone)|20
biblically accurate angel|20|biblically correct angel
honda nsx|20
glitter makeup|20
you died|20
bullet in mouth|20
heineken|20
clerical collar|20
okapi tail|20
stethoscope between breasts|20
radio controller|20
9s (nier:automata) (cosplay)|20
arm slave (mecha)|20
thick ass hair|20
staff riding|20
assassin|20
bad ass|20
cheese wheel|20
snake box sneak|20
haruba negi (style)|20
kaban (kemono friends) (cosplay)|20
star guardian pet|20
eye poke|20
star bit|20
monkey d. luffy (cosplay)|20
latex bikini|20
moe2022|20
angled foregrip|20
kneehighs pull|20
i'm such a fool|20
white polka dots|20
lagombi (armor)|20
abs cutout|20
riding machine|20
shimekazari|20
x-drive (symphogear)|20
golden spiral|20|golden ratio
yule log (cake)|20|buche de noel
mold|20
venus bikini|20
leech|20|leeches
beaver|20
storage pot|20
unworn scrunchie|20|scrunchie removed
braided tail|20
purah pad|20
chain around neck|20
multicolored rose|20
disembodied torso|20
brown trim|20
uncomfortable|20
walrus|20
sideless bangs|20
scarab|20
rest in peace (phrase)|20
brown facial hair|20
claymore (sword)|20
detergent|20
armrest|20
hacking|20
beluga whale|20
stealth handjob|20|hidden handjob
from inside|20
orange-shaped earrings|20
misskey.io username|20
pudding a la mode|20
grey undershirt|20
string choker|20
single sleeve past wrist|20
clip (weapon)|20|ammo clip|ammunition clip
ashford academy swimsuit|20
okosama lunch|20
lime hair ornament|20
mesh|20
rappelling|20
giorno giovanna's pose (jojo)|20
nilou (genshin impact) (cosplay)|20
snowman print|20
tomato juice|20
three-wheeler|20
dragon boat festival|20
cinder block|20
aiming up|20
shorts rolled up|20
pig costume|20
panty dangle|20
translucent horns|20|transparent horns
iono (pokemon) (cosplay)|20
wire fence|20`);

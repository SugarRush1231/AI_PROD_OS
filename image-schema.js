// 사진 → 프롬프트(/api/image-to-prompt): 분석 AI에게 선택지 '이름'만 주면 뜻을 오해함
// (예: 'selfie'는 우리 규칙에서 '거울 셀카, 폰이 보임'인데 팔 뻗은 셀카에도 골라 버림).
// 헷갈리기 쉬운 항목은 값마다 뜻을 붙이고, 판단 규칙을 같이 보낸다.

// 직접 적은 영어 뜻 (카탈로그 설명보다 우선): 사진에서 무엇을 보고 고를지 기준이 되는 문장
const MEANINGS = {
    'param-pov': {
        standard: 'ordinary photo taken by someone else from a normal distance; no selfie cues',
        selfie: 'MIRROR selfie: a phone or camera IS VISIBLE in the picture, usually reflected in a mirror',
        'arm-extended': 'front-camera selfie at arm\'s length: the phone is NOT visible, the arm reaches toward the lens or out of frame, very close framing, often slightly from above',
        candid: 'someone else snapped the subject casually, unposed',
        pov: 'first-person view through the photographer\'s own eyes (their hands may appear)',
        paparazzi: 'long-lens shot from far away, compressed background',
        'security-cam': 'CCTV-style high corner view',
        'vlog-cam': 'vlog self-filming angle, camera slightly above at arm length, phone not visible, subject talking to camera',
        'through-window': 'shot through window glass with reflections'
    },
    'param-human-shot': {
        'extreme-close-up': 'only part of the face (eyes, lips) fills the frame',
        'close-up': 'face and maybe neck fill the frame',
        'medium-close-up': 'head and shoulders down to the upper chest',
        'bust-shot': 'from the chest/bust up, both shoulders and some torso visible',
        'waist-shot': 'from the waist up',
        'knee-shot': 'from the knees up',
        'full-shot': 'the whole body from head to feet',
        'long-shot': 'the person is small in a wide scene'
    }
};

// 뜻을 붙여 보낼 항목 (나머지는 값 이름이 이미 뜻을 말함: cozy-cafe, golden-retriever 등)
const DESCRIBED = ['param-pov', 'param-human-shot', 'param-animal-shot', 'param-scene-shot', 'param-pose',
    'param-human-comp', 'param-human-cam-angle', 'param-animal-cam-angle', 'param-scene-cam-angle'];

// 참고 이미지 필요 항목 등: 사진 분석으로 정하면 안 되는 것
const SKIP = ['param-human-ref', 'param-scene-ref', 'param-output-mode', 'param-palette'];

function optionMeanings(catalog, id) {
    const map = {};
    const field = catalog.fields?.[id];
    if (!field) return map;
    const walk = items => items.forEach(item => {
        if (!Array.isArray(item)) return walk(item.options);
        const [value, label, description] = item;
        // 카탈로그 라벨은 '한글 (English)' 꼴 → 괄호 안 영어가 있으면 그것을 씀
        const english = /\(([^)]*[A-Za-z][^)]*)\)\s*$/.exec(label)?.[1];
        map[value] = description || english || label;
    });
    walk(field.options);
    return { ...map, ...(MEANINGS[id] || {}) };
}

/** 브라우저·앱이 보낸 {id: [값…]}에 뜻을 붙여 분석 AI에게 줄 안내로 만듦 */
function fieldGuide(fields, catalog) {
    const guide = {};
    for (const [id, values] of Object.entries(fields)) {
        if (SKIP.includes(id)) continue;
        if (!DESCRIBED.includes(id)) { guide[id] = values; continue; }
        const meanings = optionMeanings(catalog, id);
        guide[id] = Object.fromEntries(values.map(v => [v, meanings[v] || v]));
    }
    return guide;
}

const PARAM_RULES = [
    'How to choose params (decide from what is actually visible, not from what is typical):',
    '- If a field\'s allowed values are given as an object, the keys are the values and the texts are their meanings. Return the key.',
    '- param-pov: choose "selfie" ONLY if a phone, camera or mirror reflection is visible. A close selfie where no phone is visible is "arm-extended". If there are no selfie cues at all, use "standard" or "candid".',
    '- Shot size: judge by how much of the body is inside the frame.',
    '- Camera angle: if the camera looks down at the subject (forehead closer, chin smaller), choose "high-angle"; looking up is "low-angle"; omit if level.',
    '- Background: choose a background value only if it clearly matches the visible place; do not pick a seamless studio backdrop for an ordinary room or wall. Omit if unsure.',
    '- Omit any field you are not confident about rather than guessing.',
    '- The prompt text must agree with the chosen params (e.g. never mention a phone when it is not visible).'
].join('\n');

// 드롭다운으로 못 고른 특징은 따로 받아 '추가 지시' 칸에 넣음 (사진과 다르게 나오지 않게)
const EXTRA_RULE = 'extra_ko: Korean, short comma-separated phrases (max 200 chars) for visible features that the chosen params could NOT express: '
    + 'framing and camera height, head tilt and gaze, hand position, notable accessories, outfit details, background specifics. '
    + 'Only what is clearly visible; do not repeat what params already cover; empty string if nothing to add. Example: "위에서 가깝게 내려 찍은 구도, 고개를 살짝 기울임, 뱀 모양 목걸이".';

// 사진은 글자를 무시하고, 카드뉴스·포스터·썸네일 같은 디자인은 글자와 배치를 그대로 옮겨 적음.
// 글자 부분은 'Text & Layout:' 한 덩어리로 따로 둬서, 글자를 다른 도구로 얹을 거면 그 부분만 지우고 쓰게 함
// 말로 '프롬프트 끝에 붙여라'고 하면 분석 AI가 자주 빼먹음 → JSON 칸(kind, text_layout)으로 받고 서버가 붙임
const TEXT_RULE = [
    'kind: "photo" or "design". "design" = card news, poster, thumbnail, banner, infographic, meme, slide: readable text is part of the layout. "photo" = a camera picture (a small watermark or caption does not make it a design).',
    'Do not mention any text in "prompt" (describe only the visual there).',
    'text_layout: REQUIRED string when kind is "design", "" when kind is "photo". English description of every visible text element from top to bottom:',
    '  the exact wording in its original language and script inside double quotes (copy Korean exactly, mark line breaks with " / "), its position, color, relative size,',
    '  font feel (e.g. heavy rounded sans-serif) and effects (rounded box behind it, strikethrough, highlighter underline, arrow).',
    '  Start with the canvas (orientation and background color) and say where the illustration or photo sits between the texts.'
].join('\n');

/** 디자인이면 글자·배치 덩어리를 프롬프트에 붙임 (설계서는 '# Negative Prompts' 앞에) */
function withTextLayout(prompt, parsed) {
    const block = typeof parsed?.text_layout === 'string' ? parsed.text_layout.trim().slice(0, 1500) : '';
    if (!block || String(parsed.kind).toLowerCase() === 'photo') return prompt;
    const text = `Text & Layout: ${block.replace(/^Text & Layout:\s*/i, '')}`;
    const at = prompt.indexOf('# Negative Prompts');
    return at >= 0 ? `${prompt.slice(0, at).trimEnd()}\n\n${text}\n\n${prompt.slice(at)}` : `${prompt.trimEnd()}\n\n${text}`;
}

// 브라우저·앱 OCR(PaddleOCR)이 읽은 글자 → 분석 AI에게 힌트로. 정답이 아니라 힌트:
// 취소선·흐린 글자는 놓칠 수 있어서 AI가 그림을 보고 고치고 채우게 함
function ocrLines(input) {
    if (!Array.isArray(input)) return [];
    return input.slice(0, 40).flatMap(l => {
        const text = typeof l?.text === 'string' ? l.text.replace(/[\u0000-\u001f"]/g, ' ').trim().slice(0, 200) : '';
        const box = Array.isArray(l?.box) && l.box.length === 4 && l.box.every(v => Number.isFinite(+v) && +v >= 0 && +v <= 1)
            ? l.box.map(v => Math.round(+v * 100) / 100) : null;
        return text && box ? [{ text, box }] : [];
    });
}

function ocrHint(lines) {
    if (!lines.length) return 'OCR (an on-device text reader) found no text lines.';
    return ['OCR (an on-device text reader) found these text lines, top to bottom; box = [left, top, right, bottom] as fractions of the image:',
        ...lines.map((l, i) => `${i + 1}. "${l.text}" [${l.box.join(', ')}]`),
        'If kind is "design", use this exact wording in text_layout. OCR can miss faint, decorated or crossed-out text and can make small mistakes:',
        'fix obvious misreadings by looking at the image and add readable text it missed. If kind is "photo", ignore these lines.'].join('\n');
}

// 한 장/여러 장(콜라주): 브라우저·앱이 픽셀로 판단한 결과. 분석 AI는 큰 이미지를 조각내 보다가 한 장을 '3분할'로 착각함
function layoutHint(layout) {
    if (layout === 'single') return 'Layout check (measured from the pixels): this is ONE single image. Never describe it as a collage, grid, triptych, split screen or several photos, even if you see it in tiles.';
    if (layout === 'multi') return 'Layout check (measured from the pixels): this image is made of several panels separated by gutters. Say so and describe each panel in order.';
    return '';
}

module.exports = { fieldGuide, PARAM_RULES, EXTRA_RULE, TEXT_RULE, withTextLayout, ocrLines, ocrHint, layoutHint, optionMeanings };

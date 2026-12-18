import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/**
 * Канарейка от повторения истории с потерей логирования.
 *
 * Правило biome `noConsole` имеет деструктивный unsafe-автофикс: команда
 * `biome check --write --unsafe .` удаляет вызовы console вместе с диагностикой.
 * Однажды это уже произошло — ошибки ИИ и Telegram молча проглатывались,
 * и понять, работает ли Gemini, было невозможно.
 *
 * Если такое случится снова, этот тест упадёт и не даст сделать коммит.
 */
test('логирование в src/ не вырезано форматтером', () => {
  const files = readdirSync(srcDir).filter((name) => name.endsWith('.js'));
  assert.ok(files.length > 0, 'В src/ не найдено ни одного модуля');

  let calls = 0;
  for (const file of files) {
    const code = readFileSync(join(srcDir, file), 'utf8');
    calls += code.match(/console\.(error|warn|log|info|debug)/g)?.length ?? 0;
  }

  assert.ok(
    calls >= 3,
    `Найдено вызовов console.*: ${calls}. Похоже, их удалил автофикс biome ` +
      '(правило noConsole + флаг --unsafe). Логирование обязательно: в Cloudflare Worker ' +
      'console — единственный механизм диагностики.'
  );
});

test('точка входа экспортирует обработчики scheduled и fetch', async () => {
  const module = await import('../src/index.js');
  assert.equal(typeof module.default.scheduled, 'function');
  assert.equal(typeof module.default.fetch, 'function');
});

test('валидация owner/repo отсекает подмену пути и слишком длинные имена', async () => {
  const { isValidRepoName } = await import('../src/utils.js');

  assert.equal(isValidRepoName('XTLS/Xray-core'), true);
  assert.equal(isValidRepoName('my.name/re.po'), true);
  assert.equal(isValidRepoName(`${'a'.repeat(39)}/${'b'.repeat(100)}`), true);

  assert.equal(isValidRepoName('../etc'), false);
  assert.equal(isValidRepoName('a/..'), false);
  assert.equal(isValidRepoName('./x'), false);
  assert.equal(isValidRepoName(`${'a'.repeat(40)}/b`), false);
  assert.equal(isValidRepoName(`a/${'b'.repeat(101)}`), false);
  assert.equal(isValidRepoName('без-слэша'), false);
});

test('chunkText делит длинный текст по лимиту Telegram', async () => {
  const { chunkText } = await import('../src/utils.js');
  const chunks = chunkText('a'.repeat(25), 10);
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [10, 10, 5]
  );
  assert.equal(chunkText('короткий', 100).length, 1);
});

test('модель Gemini берётся из переменной окружения', async () => {
  const { resolveGeminiModel } = await import('../src/ai.js');
  assert.equal(resolveGeminiModel({}), 'gemini-3.5-flash-lite');
  assert.equal(
    resolveGeminiModel({ GEMINI_MODEL: 'gemini-3.5-flash-lite' }),
    'gemini-3.5-flash-lite'
  );
});

test('дубли репозиториев при пагинации GitHub отбрасываются', async () => {
  const edge = (name) => ({
    starredAt: '2026-01-01T00:00:00Z',
    node: {
      nameWithOwner: name,
      description: '',
      url: `https://github.com/${name}`,
      isArchived: false,
      releases: { nodes: [] },
    },
  });

  // Вторая страница намеренно повторяет 'b/two' — так ведёт себя GitHub,
  // когда порядок пагинации оказывается нестабильным.
  const pages = [
    {
      totalCount: 3,
      pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
      edges: [edge('a/one'), edge('b/two')],
    },
    {
      totalCount: 3,
      pageInfo: { hasNextPage: false, endCursor: null },
      edges: [edge('b/two'), edge('c/three')],
    },
  ];

  let call = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const page = pages[Math.min(call, pages.length - 1)];
    call += 1;
    const body = JSON.stringify({ data: { user: { starredRepositories: page } } });
    return {
      ok: true,
      status: 200,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  };

  try {
    const { fetchStarredWithReleases } = await import('../src/github.js');
    const result = await fetchStarredWithReleases({ GITHUB_USERNAME: 'u', GITHUB_TOKEN: 't' });

    assert.deepEqual(
      result.repos.map((repo) => repo.fullName),
      ['a/one', 'b/two', 'c/three']
    );
    assert.equal(result.skipped, 1, 'Дубль должен быть отброшен и посчитан');
    assert.equal(result.totalCount, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** Подменяет ответ Gemini на заданный и возвращает функцию восстановления. */
function mockGeminiResponse(payload) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const body = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test('ответ Gemini имеет приоритет над резервным провайдером', async () => {
  const restore = mockGeminiResponse({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ответ от Gemini' }] } }],
  });

  let cloudflareCalled = false;
  try {
    const { askAI } = await import('../src/ai.js');
    const result = await askAI(
      {
        GEMINI_API_KEY: 'test-key',
        AI: {
          run: async () => {
            cloudflareCalled = true;
            return { response: 'резерв' };
          },
        },
      },
      { prompt: 'тест', maxTokens: 100 }
    );

    assert.equal(result.text, 'ответ от Gemini');
    assert.match(result.provider, /Gemini/);
    assert.equal(cloudflareCalled, false, 'Резерв не должен вызываться, если Gemini ответил');
  } finally {
    restore();
  }
});

test('пустой ответ Gemini приводит к откату на Workers AI', async () => {
  // Так выглядит исчерпанный лимит вывода: HTTP 200, но текст пустой,
  // потому что весь бюджет ушёл на внутренние «размышления» модели.
  const restore = mockGeminiResponse({
    candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }],
    usageMetadata: { promptTokenCount: 1200, thoughtsTokenCount: 4096, candidatesTokenCount: 0 },
  });

  try {
    const { askAI } = await import('../src/ai.js');
    const result = await askAI(
      {
        GEMINI_API_KEY: 'test-key',
        AI: { run: async () => ({ response: 'ответ от резерва' }) },
      },
      { prompt: 'тест', maxTokens: 100 }
    );

    assert.ok(result, 'Должен вернуться ответ резервного провайдера');
    assert.equal(result.text, 'ответ от резерва');
    assert.match(result.provider, /Workers AI/);
  } finally {
    restore();
  }
});

test('следующий запрос снова пробует Gemini, а не остаётся на резерве', async () => {
  // Проверяем отсутствие «залипшего» состояния: после неудачи Gemini
  // следующий вызов обязан снова обратиться к нему первым.
  const env = {
    GEMINI_API_KEY: 'test-key',
    AI: { run: async () => ({ response: 'резерв' }) },
  };
  const { askAI } = await import('../src/ai.js');

  const failed = mockGeminiResponse({
    candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }],
  });
  try {
    const first = await askAI(env, { prompt: 'тест', maxTokens: 100 });
    assert.match(first.provider, /Workers AI/, 'Первый вызов должен уйти на резерв');
  } finally {
    failed();
  }

  const restored = mockGeminiResponse({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'снова Gemini' }] } }],
  });
  try {
    const second = await askAI(env, { prompt: 'тест', maxTokens: 100 });
    assert.equal(second.text, 'снова Gemini', 'Второй вызов обязан снова использовать Gemini');
    assert.match(second.provider, /Gemini/);
  } finally {
    restored();
  }
});

test('Gemini получает заданный уровень размышлений и на lite-модели, затем обычный запрос', async () => {
  // Уровень задаётся переменной GEMINI_THINKING (по умолчанию HIGH).
  // Первая попытка идёт с ним, вторая — без thinkingConfig: так мы страхуемся
  // на случай, если платформа не примет это поле. Проверяем на lite-модели:
  // именно она выбрана рабочей.
  const originalFetch = globalThis.fetch;
  let call = 0;
  const sentBodies = [];

  globalThis.fetch = async (_url, init) => {
    call += 1;
    sentBodies.push(JSON.parse(init.body));
    const payload =
      call === 1
        ? { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }
        : {
            candidates: [
              { finishReason: 'STOP', content: { parts: [{ text: 'ответ во втором режиме' }] } },
            ],
          };
    const body = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };

  try {
    const { askAI } = await import('../src/ai.js');
    let cloudflareCalled = false;

    const result = await askAI(
      {
        GEMINI_API_KEY: 'test-key',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_THINKING: 'MEDIUM',
        AI: {
          run: async () => {
            cloudflareCalled = true;
            return { response: 'резерв' };
          },
        },
      },
      { prompt: 'тест', maxTokens: 100 }
    );

    assert.equal(sentBodies[0].generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
    assert.equal(sentBodies[1].generationConfig.thinkingConfig, undefined);
    assert.equal(result.text, 'ответ во втором режиме');
    assert.equal(cloudflareCalled, false, 'До резервного провайдера дойти не должно');
    assert.equal(call, 2, 'Должно быть ровно две попытки');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('временный сбой GitHub (522) не валит проверку — срабатывает повтор', async () => {
  // Ровно это случилось 26 октября: GitHub вернул 522, и проверка по расписанию
  // падала с ошибкой. Теперь такой ответ приводит к повтору, а не к сбою.
  const originalFetch = globalThis.fetch;
  let call = 0;

  const page = {
    totalCount: 1,
    pageInfo: { hasNextPage: false, endCursor: null },
    edges: [
      {
        starredAt: '2026-01-01T00:00:00Z',
        node: {
          nameWithOwner: 'a/one',
          description: '',
          url: 'https://github.com/a/one',
          isArchived: false,
          releases: { nodes: [] },
        },
      },
    ],
  };

  globalThis.fetch = async () => {
    call += 1;
    if (call === 1) {
      return {
        ok: false,
        status: 522,
        text: async () => 'error code: 522',
        json: async () => ({}),
      };
    }
    const body = JSON.stringify({ data: { user: { starredRepositories: page } } });
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };

  try {
    const { fetchStarredWithReleases } = await import('../src/github.js');
    const result = await fetchStarredWithReleases({ GITHUB_USERNAME: 'u', GITHUB_TOKEN: 't' });

    assert.equal(result.repos.length, 1, 'После повтора данные должны быть получены');
    assert.equal(call, 2, 'Должен быть ровно один повтор');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('проверка модели подставляет её имя в URL', async () => {
  // Команда /ai <модель> позволяет перебрать варианты без передеплоя,
  // поэтому имя из параметра обязано попадать в запрос.
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';

  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    const body = JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ок' }] } }],
    });
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };

  try {
    const { testGemini } = await import('../src/ai.js');
    const result = await testGemini(
      { GEMINI_API_KEY: 'test-key' },
      { model: 'gemini-2.5-flash-lite' }
    );

    assert.match(requestedUrl, /models\/gemini-2\.5-flash-lite:generateContent/);
    assert.equal(result.ok, true);
    assert.equal(result.model, 'gemini-2.5-flash-lite');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('для lite-модели по умолчанию уходит HIGH, а не MINIMAL', async () => {
  // gemini-3.5-flash-lite умеет размышлять, но по умолчанию выбирает MINIMAL.
  // Если не передать thinkingConfig, бот ответил бы в самом слабом режиме,
  // а неверное значение переменной не должно превращаться в MINIMAL.
  const originalFetch = globalThis.fetch;
  const sentBodies = [];

  globalThis.fetch = async (_url, init) => {
    sentBodies.push(JSON.parse(init.body));
    const body = JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ок' }] } }],
    });
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };

  try {
    const { askAI, resolveGeminiModel } = await import('../src/ai.js');
    assert.equal(resolveGeminiModel({}), 'gemini-3.5-flash-lite');

    const result = await askAI(
      {
        GEMINI_API_KEY: 'test-key',
        // Такого уровня нет: должно сработать значение по умолчанию — HIGH.
        GEMINI_THINKING: 'MINIMAL',
      },
      { prompt: 'тест', maxTokens: 100 }
    );

    assert.equal(sentBodies[0].generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
    assert.equal(sentBodies.length, 1, 'Должна быть ровно одна попытка — уровень приняли');
    assert.equal(result.text, 'ок');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** Минимальная заглушка KV: get/put/delete в памяти. */
function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key, type) {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

test('вопрос принимается следующим сообщением, без force_reply', async () => {
  // Регрессия: раньше бот отправлял сообщение с force_reply, и Telegram
  // восстанавливал поле ответа при каждом открытии чата — даже без нажатия
  // кнопки «Спросить ИИ». Теперь контекст живёт в KV, а поле ввода не трогаем.
  const originalFetch = globalThis.fetch;
  const telegramCalls = [];
  const kv = makeKv({ 'ask:1:1': 'a/one' });

  globalThis.fetch = async (url, init) => {
    const target = String(url);

    if (target.includes('api.telegram.org')) {
      const payload = JSON.parse(init.body);
      telegramCalls.push({ method: target.split('/').pop(), payload });
      const body = JSON.stringify({ ok: true, result: { message_id: 1 } });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    }

    if (target.includes('/readme')) {
      return { ok: true, status: 200, text: async () => 'README проекта', json: async () => ({}) };
    }

    if (target.includes('/repos/')) {
      const body = JSON.stringify({
        description: 'описание',
        html_url: 'https://github.com/a/one',
      });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    }

    const body = JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ответ модели' }] } }],
    });
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };

  try {
    const { handleTelegramMessage } = await import('../src/commands.js');
    await handleTelegramMessage(
      { RELEASES_KV: kv, ALLOWED_TELEGRAM_ID: '1', GEMINI_API_KEY: 'test-key' },
      { text: 'Что это за проект?', from: { id: 1 }, chat: { id: 1 } }
    );

    const sends = telegramCalls.filter((call) => call.method === 'sendMessage');
    assert.ok(sends.length > 0, 'Бот должен отправить хотя бы одно сообщение');

    for (const call of sends) {
      assert.equal(
        call.payload.reply_markup?.force_reply,
        undefined,
        'force_reply не должен отправляться'
      );
    }

    assert.equal(kv.store.has('ask:1:1'), false, 'Контекст вопроса должен быть очищен');
    assert.ok(
      sends.some((call) => String(call.payload.text).includes('ответ модели')),
      'В чат должен уйти ответ по репозиторию'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

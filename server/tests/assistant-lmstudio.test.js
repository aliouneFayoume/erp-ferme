const { demanderConseil, estConfigure } = require('../src/assistant');

const VARS = ['LMSTUDIO_BASE_URL', 'LMSTUDIO_MODEL', 'LMSTUDIO_API_KEY', 'LMSTUDIO_REASONING_EFFORT', 'LMSTUDIO_MAX_TOKENS', 'ANTHROPIC_API_KEY'];

describe('assistant — fournisseur local LM Studio', () => {
    const sauvegarde = {};
    const fetchOrigine = global.fetch;

    beforeEach(() => {
        VARS.forEach((v) => { sauvegarde[v] = process.env[v]; delete process.env[v]; });
        global.fetch = jest.fn();
    });
    afterEach(() => {
        VARS.forEach((v) => { if (sauvegarde[v] === undefined) delete process.env[v]; else process.env[v] = sauvegarde[v]; });
        global.fetch = fetchOrigine;
    });

    const reponseOk = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });

    test('est configuré dès que LMSTUDIO_BASE_URL est défini, sans clé Anthropic', () => {
        expect(estConfigure()).toBe(false);
        process.env.LMSTUDIO_BASE_URL = 'http://localhost:1234/v1';
        expect(estConfigure()).toBe(true);
    });

    test('appelle /chat/completions avec le prompt système et l’historique', async () => {
        process.env.LMSTUDIO_BASE_URL = 'http://localhost:1234/v1/';
        process.env.LMSTUDIO_MODEL = 'qwen/qwen3.8-27b';
        global.fetch.mockResolvedValue(reponseOk('Voici un conseil.'));
        const texte = await demanderConseil([{ role: 'user', content: 'Mildiou sur tomate ?' }]);
        expect(texte).toBe('Voici un conseil.');
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe('http://localhost:1234/v1/chat/completions');
        const corps = JSON.parse(options.body);
        expect(corps.model).toBe('qwen/qwen3.8-27b');
        expect(corps.messages[0].role).toBe('system');
        expect(corps.messages[1]).toEqual({ role: 'user', content: 'Mildiou sur tomate ?' });
        expect(corps.reasoning_effort).toBeUndefined();
        expect(options.headers.Authorization).toBeUndefined();
    });

    test('transmet l’effort de raisonnement et la clé seulement si définis', async () => {
        process.env.LMSTUDIO_BASE_URL = 'http://localhost:1234/v1';
        process.env.LMSTUDIO_REASONING_EFFORT = 'low';
        process.env.LMSTUDIO_API_KEY = 'secret';
        global.fetch.mockResolvedValue(reponseOk('ok'));
        await demanderConseil([{ role: 'user', content: 'Bonjour' }]);
        const [, options] = global.fetch.mock.calls[0];
        expect(JSON.parse(options.body).reasoning_effort).toBe('low');
        expect(options.headers.Authorization).toBe('Bearer secret');
    });

    test('retire un bloc <think> laissé dans la réponse', async () => {
        process.env.LMSTUDIO_BASE_URL = 'http://localhost:1234/v1';
        global.fetch.mockResolvedValue(reponseOk('<think>réflexion interne</think>\nRéponse finale.'));
        expect(await demanderConseil([{ role: 'user', content: 'Q' }])).toBe('Réponse finale.');
    });

    test('lève une erreur sur HTTP non-2xx ou réponse vide', async () => {
        process.env.LMSTUDIO_BASE_URL = 'http://localhost:1234/v1';
        global.fetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
        await expect(demanderConseil([{ role: 'user', content: 'Q' }])).rejects.toThrow('HTTP 500');
        global.fetch.mockResolvedValue(reponseOk('<think>tout le budget</think>'));
        await expect(demanderConseil([{ role: 'user', content: 'Q' }])).rejects.toThrow('vide');
    });
});

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { PAGES_SECTEUR, PAGES_LEGALES, PAGES_PUBLIQUES } = require('../src/pagesPubliques');
const { securiteHeaders } = require('../src/csp');

// Les pages de secteur et les pages légales sont GÉNÉRÉES (outils/generer-pages-marketing.js) : ces tests empêchent
// qu'elles dérivent de la page d'accueil, qu'un lien casse ou qu'une page sorte de la liste des routes et de la CSP.
const WEB = path.join(__dirname, '..', '..', 'web');
const lire = (nom) => fs.readFileSync(path.join(WEB, nom), 'utf8');
const TOUTES = ['decouvrir', ...PAGES_PUBLIQUES];

describe('pages marketing générées', () => {
    test.each(PAGES_PUBLIQUES)('%s : un seul titre h1, un titre de page et une description propres, URL canonique', (nom) => {
        const html = lire(`${nom}.html`);
        expect(html.match(/<h1[ >]/g)).toHaveLength(1);
        expect(html).toMatch(/<title>[^<]{10,}<\/title>/);
        expect(html).toMatch(/<meta name="description" content="[^"]{60,}"/);
        expect(html).toContain(`<link rel="canonical" href="https://massla.sn/${nom}" />`);
        expect(html).toContain('<meta name="theme-color" content="#0F3D2E" />');
    });

    test('chaque page a un titre différent', () => {
        const titres = TOUTES.map((nom) => lire(`${nom}.html`).match(/<title>([^<]*)<\/title>/)[1]);
        expect(new Set(titres).size).toBe(titres.length);
    });

    test.each(PAGES_PUBLIQUES)('%s : les données structurées sont du JSON valide', (nom) => {
        const blocs = [...lire(`${nom}.html`).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
        expect(blocs.length).toBeGreaterThan(0);
        blocs.forEach((b) => expect(() => JSON.parse(b[1])).not.toThrow());
    });

    test.each(PAGES_SECTEUR)('%s : questions fréquentes balisées pour Google, formulaire de démo présent', (nom) => {
        const html = lire(`${nom}.html`);
        const faq = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((b) => JSON.parse(b[1])).find((j) => j['@type'] === 'FAQPage');
        expect(faq.mainEntity.length).toBeGreaterThanOrEqual(4);
        expect(html).toContain('id="modal-contact"');
        expect(html).toContain('/js/dist/marketing.min.js');
        // la page résume ses propres questions : même nombre de <details> que de questions balisées
        expect(html.match(/<details name="faq"/g)).toHaveLength(faq.mainEntity.length);
    });

    // Jamais de faux témoignage : la section d'avis est alimentée UNIQUEMENT par GET /api/avis (avis réels approuvés
    // par la modération) et reste cachée, titre compris, tant qu'il n'y en a aucun.
    test.each(PAGES_SECTEUR)('%s : section d\'avis réels, cachée par défaut, sans témoignage écrit en dur', (nom) => {
        const html = lire(`${nom}.html`);
        expect(html).toMatch(/<section[^>]*id="avis"[^>]*data-avis-section hidden>/);
        expect(html).toContain('<div class="avis-grid" id="avis-grid" hidden></div>');
        expect(html).not.toContain('class="avis-card"');
        // pas de balisage Review/AggregateRating : Google interdit les avis auto-déclarés sur sa propre organisation
        expect(html).not.toMatch(/"@type":\s*"(Review|AggregateRating)"/);
    });

    // Seuls les relevés d'animaux (pesée, vaccination, traitement, observation) passent par la file hors ligne
    // (offline-queue.js) : nouvel animal, saillie, mise-bas et changement de statut demandent une connexion. La page
    // Élevage dit exactement cela, ni plus ni moins.
    test("la page Élevage décrit le hors-ligne tel qu'il est : relevés oui, nouvel animal / saillie / mise-bas non", () => {
        const vue = fs.readFileSync(path.join(WEB, 'js', 'views', 'elevage.js'), 'utf8');
        expect((vue.match(/OfflineQueue\.ajouter/g) || []).length).toBe(1); // une seule écriture est mise en file : le relevé
        expect(vue).toContain('/releves`'); // et c'est bien la route des relevés d'un animal
        const html = lire('elevage.html');
        expect(html).toContain('Peut-on saisir sans réseau dans les enclos');
        expect(html).toContain('pesées, vaccinations, traitements et observations');
        expect(html).toContain('demande en revanche une connexion');
    });

    // Hors ligne, seuls les relevés de production, les pesées et soins des animaux et la logistique passent par la file
    // d'attente ; commandes, paiements, stock et comptabilité demandent une connexion. La page d'accueil dit cela et ne
    // promet pas « toutes les données ». Le texte des données structurées (Google) doit rester identique à la page visible.
    test("la page d'accueil décrit le hors-ligne du terrain, sans promettre « toutes les données »", () => {
        const html = lire('decouvrir.html');
        expect(html).not.toMatch(/toutes les données|fonctionne hors ligne|fonctionnement hors ligne|Fonctionne sans internet/);
        // seuls les relevés se saisissent sans réseau : ni les stocks, ni les encaissements, ni les ventes
        expect(html).not.toMatch(/encaissements\s*(—|-)\s*même sans réseau/);
        expect(html).toContain('saisissez vos relevés dans le poulailler');
        expect(html).toContain("Vos ventes s'enregistrent dès que vous avez du réseau");
        // la page d'accueil range ses données structurées dans un @graph (Organization, SoftwareApplication, FAQPage)
        const noeuds = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((b) => {
            const j = JSON.parse(b[1]);
            return j['@graph'] || [j];
        });
        const faq = noeuds.find((n) => n['@type'] === 'FAQPage');
        const reponse = faq.mainEntity.find((q) => q.name.includes('sans connexion internet')).acceptedAnswer.text;
        expect(reponse).toContain('demandent une connexion');
        expect(html).toContain(`<p>${reponse}</p>`);
    });

    // Offre Gratuit / Pro tout inclus (dossier Easystart). Rien d'inventé : seules les fonctions qui existent sont
    // annoncées, les autres sont marquées « bientôt ». L'ancienne grille ne doit plus apparaître nulle part.
    // Décision du propriétaire (2026-10-15) : l'offre gratuite est un ESSAI de 30 jours (puis consultation seule jusqu'au
    // passage en Pro) ; Pro = les fonctions de la grille, sans « tout inclus » (la version complète reste réservée à la
    // ferme Massla) ; élevage, paie, logistique, comptabilité : sur demande.
    describe("offre : essai gratuit 30 jours / Pro", () => {
        const accueil = () => lire('decouvrir.html');
        const noeuds = () =>
            [...accueil().matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((b) => {
                const j = JSON.parse(b[1]);
                return j['@graph'] || [j];
            });

        test('titre, sous-titre et deux portes d\'entrée : essai gratuit et démo', () => {
            const html = accueil();
            expect(html).toContain('Sachez exactement ce que chaque lot, bassin, parcelle ou troupeau <em>vous rapporte.</em>');
            expect(html).toContain('Essayez gratuitement 30 jours, sans carte bancaire.');
            expect(html).toMatch(/data-source="essai"[^>]*>Essayer gratuitement<\/a>/);
            expect(html).toMatch(/data-source="demo"[^>]*>Demander ma démo<\/a>/);
        });

        test('grille : essai gratuit 30 jours à 0, Pro à 10 000 FCFA par mois, mise en place offerte, sans carte bancaire', () => {
            const html = accueil();
            expect(html).toContain('<h3>Essai gratuit</h3>');
            expect(html).toContain('pendant 30 jours');
            expect(html).toContain('<h3>Pro</h3>');
            expect(html).toContain('10&nbsp;000<span class="devise">FCFA</span>');
            // la version complète est réservée à la ferme Massla : le reste se fait sur demande, jamais promis dans l'offre
            expect(html).toContain('Élevage, paie, logistique, comptabilité : disponibles sur demande.');
            expect(html).toContain('vos lots restent consultables');
            expect(html).toContain('Offre de lancement : installation + formation offertes.');
            expect(html).toContain('Sans carte bancaire. Sans engagement.');
            const offres = noeuds().find((n) => n['@type'] === 'SoftwareApplication').offers;
            expect(offres.map((o) => [o.price, o.priceCurrency])).toEqual([['0', 'XOF'], ['10000', 'XOF']]);
        });

        test("l'ancienne grille et son vocabulaire ont disparu de TOUTES les pages publiques", () => {
            for (const nom of TOUTES) {
                expect(lire(`${nom}.html`)).not.toMatch(/Socle Essentiel|Pack tout compris|à la carte|modules additionnels|tout inclus|(25|75|85)(\s|&nbsp;)000(\s|&nbsp;)FCFA/i);
            }
        });

        test("pas de promesse sur ce qui n'existe pas : quittances, relances avant échéance, export PDF", () => {
            const html = accueil();
            expect(html).not.toMatch(/quittance/i);
            expect(html).not.toMatch(/avant échéance/i);
            expect(html).not.toMatch(/alerte avant la rupture/i);
            expect(html).toContain('Export PDF / historique complet <span class="etiquette-bientot">bientôt</span>');
        });

        test("le bilan du lot (marge) existe depuis la migration 36 : annoncé comme acquis, avec ce qu'il demande à l'utilisateur", () => {
            const html = accueil();
            // plus de « bientôt » sur le coût, les ventes et la marge du lot
            expect(html).not.toMatch(/Coût, ventes et marge du lot : <span class="etiquette-bientot">/);
            expect(html).toContain('soit la marge du lot');
            // honnête sur le fonctionnement : le prix de l'aliment et les frais se saisissent, le lot se choisit sur chaque vente
            expect(html).toContain("Vous indiquez le prix de l'aliment et vos frais, et vous choisissez le lot sur chaque vente.");
        });

        test("la section Résultats reste un emplacement sans chiffre ni témoignage inventé", () => {
            const html = accueil();
            expect(html).toContain('Premiers résultats terrain en cours — chiffres réels de fermes pilotes publiés ici dès le premier cycle terminé.');
            expect(html).not.toMatch(/\+\s?\d+\s?%|\d+\s?%\s+de (marge|mortalité)/);
        });

        test('un lien WhatsApp « réponse vocale acceptée » dans chaque section, et le lien /decouvrir reste fonctionnel', () => {
            const html = accueil();
            expect((html.match(/class="aide-whatsapp"/g) || []).length).toBeGreaterThanOrEqual(6);
            expect(html).toContain('Questions ? Écrivez-nous sur WhatsApp — réponse vocale acceptée');
            expect(html).toContain('<link rel="canonical" href="https://massla.sn/decouvrir" />');
        });

        test("l'emplacement vidéo n'est affiché que lorsqu'une vraie vidéo existe : aucun lecteur vide", () => {
            expect(accueil()).not.toMatch(/<video|<iframe/);
        });
    });

    // Aucune table ne relie un animal à une ligne de commande : la vente (module Commandes, produit « tête » rattaché à
    // une espèce) et le statut de la fiche sont deux gestes distincts. La page ne doit pas promettre un lien automatique.
    test('la page Élevage ne promet pas de vente ni d\'encaissement automatiques des animaux', () => {
        expect(lire('elevage.html')).not.toContain('Vendez vos animaux');
        expect(lire('elevage.html')).toContain('Ventes et sorties');
    });

    test('le script révèle la section entière quand un avis réel existe', () => {
        expect(lire('js/avis-decouvrir.js')).toMatch(/closest\('\[data-avis-section\]'\)/);
    });

    test.each(PAGES_LEGALES)('%s : aucun bouton de démo qui pointerait vers un formulaire absent', (nom) => {
        const html = lire(`${nom}.html`);
        expect(html).not.toContain('data-open-contact');
        expect(html).not.toContain('id="modal-contact"');
    });

    test('les mentions légales portent les identifiants de la société', () => {
        const html = lire('mentions.html');
        expect(html).toContain('FAYSSALAME');
        expect(html).toContain('012050225');
        expect(html).toContain('SN.DKR.2025.B.13520');
    });

    test('tous les liens internes pointent vers une page ou un fichier qui existe', () => {
        // Les bundles /js/dist/*.min.js sont GÉNÉRÉS par web/build.js : le dossier est ignoré par git, donc absent
        // d'un checkout propre (CI). On vérifie qu'ils sont déclarés dans build.js et que leurs sources existent.
        const bundles = {};
        for (const [, bundle, liste] of lire('build.js').matchAll(/'([\w-]+\.min\.js)':\s*\[([^\]]*)\]/g)) {
            bundles[bundle] = [...liste.matchAll(/'([^']+)'/g)].map((m) => m[1]);
        }
        const manquants = [];
        for (const nom of TOUTES) {
            for (const [, href] of lire(`${nom}.html`).matchAll(/(?:href|src)="(\/[^"#?]*)/g)) {
                if (href.startsWith('//') || href.startsWith('/api/')) continue;
                if (href.startsWith('/js/dist/')) {
                    const sources = bundles[href.slice('/js/dist/'.length)];
                    if (!sources || sources.length === 0 || sources.some((s) => !fs.existsSync(path.join(WEB, s)))) manquants.push(`${nom}.html → ${href}`);
                    continue;
                }
                const cible = href === '/' ? 'index.html' : PAGES_PUBLIQUES.includes(href.slice(1)) || href === '/decouvrir' ? `${href.slice(1)}.html` : href.slice(1);
                if (!fs.existsSync(path.join(WEB, cible))) manquants.push(`${nom}.html → ${href}`);
            }
        }
        expect(manquants).toEqual([]);
    });

    test("la page d'accueil renvoie vers chaque secteur et vers les pages légales", () => {
        const html = lire('decouvrir.html');
        PAGES_PUBLIQUES.forEach((nom) => expect(html).toContain(`href="/${nom}"`));
    });

    // Décision du propriétaire (2026-12-01) : un visiteur de la page d'accueil, quelle que soit sa production, doit s'y
    // reconnaître. Aucune filière ne passe « en second » : une puce dans l'en-tête et une carte à part entière chacune.
    test("la page d'accueil traite les quatre filières à égalité (puces du haut de page + une carte chacune)", () => {
        const html = lire('decouvrir.html');
        for (const nom of PAGES_SECTEUR) {
            const puces = html.match(new RegExp(`<a class="puce-secteur" href="/${nom}"`, 'g')) || [];
            expect(puces).toHaveLength(1);
            const cartes = html.match(new RegExp(`<article class="secteur-card">(?:(?!</article>)[\\s\\S])*href="/${nom}"`, 'g')) || [];
            expect(cartes).toHaveLength(1);
        }
        expect(html.match(/<article class="secteur-card">/g)).toHaveLength(PAGES_SECTEUR.length);
        // plus aucune formulation qui range une filière derrière les autres, ni titre centré sur la volaille
        expect(html).not.toMatch(/Pensé pour l'aviculture et la pisciculture|d'abord pour les fermes avicoles|Maraîchage et élevage : disponibles sur demande|lot de poulets <em>/);
        // les quatre premières cartes précèdent le reste du contenu (juste après l'en-tête de page)
        expect(html.indexOf('id="secteurs"')).toBeLessThan(html.indexOf('id="probleme"'));
    });

    test('le fichier de validation Google Search Console est présent (le supprimer fait perdre le statut de propriétaire)', () => {
        expect(lire('google0aab26dec2f307df.html')).toBe('google-site-verification: google0aab26dec2f307df.html');
    });

    test('le plan du site liste toutes les pages publiques', () => {
        const plan = lire('sitemap.xml');
        TOUTES.forEach((nom) => expect(plan).toContain(`<loc>https://massla.sn/${nom}</loc>`));
        const robots = lire('robots.txt');
        expect(robots).toContain('Sitemap: https://massla.sn/sitemap.xml');
        expect(robots).toContain('Disallow: /api/');
    });

    test('le plan du site liste aussi l\'accueil et l\'inscription, avec une date par page', () => {
        const plan = lire('sitemap.xml');
        expect(plan).toContain('<loc>https://massla.sn/</loc>');
        expect(plan).toContain('<loc>https://massla.sn/inscription.html</loc>');
        expect(plan.match(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/g)).toHaveLength(plan.match(/<url>/g).length);
    });

    test('l\'accueil (écran de connexion) a une description et un canonical', () => {
        const html = lire('index.html');
        expect(html).toContain('<meta name="description"');
        expect(html).toContain('<link rel="canonical" href="https://massla.sn/" />');
        expect(html).not.toContain('noindex');
    });

    test.each(['portail', 'verifier-email', 'approuver-avis', 'essai', 'mot-de-passe-oublie', 'reinitialiser-mot-de-passe'])(
        '%s.html est exclue de l\'index Google',
        (nom) => expect(lire(`${nom}.html`)).toContain('<meta name="robots" content="noindex" />')
    );
});

describe('pages marketing — sécurité (CSP)', () => {
    const app = express();
    app.use(securiteHeaders);
    app.get('*', (req, res) => res.send('ok'));
    const csp = async (chemin) => (await request(app).get(chemin)).headers['content-security-policy'];

    test.each([...PAGES_SECTEUR, 'confidentialite'].flatMap((n) => [`/${n}`, `/${n}.html`]))('%s porte le suivi d\'audience', async (chemin) => {
        expect(await csp(chemin)).toContain('https://www.googletagmanager.com');
    });

    test('les mentions légales restent sur la CSP stricte (aucun suivi tiers)', async () => {
        for (const chemin of ['/mentions', '/mentions.html']) {
            const politique = await csp(chemin);
            expect(politique).not.toContain('googletagmanager');
            expect(politique).not.toContain('facebook');
        }
    });
});

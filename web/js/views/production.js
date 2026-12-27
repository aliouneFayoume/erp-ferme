window.Views = window.Views || {};

const OFFLINE_MODE_KEY = 'erp_offline_mode';

function isOfflineMode() {
  return localStorage.getItem(OFFLINE_MODE_KEY) === '1';
}

const SECTEUR_UNITE = { Avicole: 'sujets', Piscicole: 'alevins/poissons', 'Maraîcher': 'plants', 'Ostréiculture': 'huîtres' };

// Ostréiculture (V1) : vocabulaire du terrain. Les valeurs (clés) sont celles du serveur (server/src/ostreiculture.js).
const SECTEUR_OSTREICULTURE = 'Ostréiculture';
const TYPES_STRUCTURE_LABEL = { GUIRLANDE: 'Guirlande de coquilles', POCHE: 'Poche', TABLE: 'Table', LIGNE: 'Ligne', COLLECTEUR: 'Collecteur', AUTRE: 'Autre' };
const ORIGINES_LOT_LABEL = { CAPTAGE: 'Captage', ACHAT: 'Achat de naissain', CUEILLETTE: 'Cueillette de jeunes huîtres' };
const DESTINATIONS_RECOLTE_LABEL = { FRAIS: 'Vente fraîche', TRANSFORMATION: 'Transformation', FAMILLE: 'Consommation familiale' };
const ENTRETIEN_LABEL = { NETTOYAGE: 'Nettoyage', DEDOUBLAGE: 'Dédoublage', HAUTEUR: 'Hauteur changée' };
// Phrase d'aide affichée sous « Type de structure » : une explication simple de ce que l'option choisie désigne.
const AIDE_STRUCTURE = {
  '': "Choisissez comment vos huîtres sont installées dans l'eau. Vous pouvez laisser vide.",
  GUIRLANDE: "Des coquilles enfilées sur une corde : le naissain (les larves) s'y fixe. La guirlande est accrochée à des poteaux dans l'eau.",
  POCHE: "Un sac en filet où l'on met les jeunes huîtres pour qu'elles grossissent à l'abri.",
  TABLE: "Une table posée dans l'eau, qui porte plusieurs poches.",
  LIGNE: "Une longue corde tendue dans l'eau, d'où pendent les huîtres ou les poches.",
  COLLECTEUR: "Un support fait pour attraper le naissain : coupelles, tuiles, bouteilles recyclées…",
  AUTRE: "Une autre façon d'installer les huîtres. Précisez-la dans les notes d'un relevé si besoin.",
};
const optionsListe = (labels, vide = '—') => `<option value="">${vide}</option>${Object.entries(labels).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}`;

// Spéculation d'un lot avicole (clés identiques à server/src/routes/production.js).
const SPECULATIONS_LABEL = { CHAIR: 'Poulet de chair', POULETTE: 'Poulette', PONTE: 'Pondeuse', REPRO_CHAIR: 'Reproducteurs chair', REPRO_PONTE: 'Reproducteurs ponte' };
const estAvicole = (nom, nomParent) => nom === 'Avicole' || nomParent === 'Avicole';
// Pas d'œufs à saisir sur un lot de chair ou de poulettes. Spéculation non précisée : on garde le champ (comportement historique).
const saisitDesOeufs = (speculation) => speculation !== 'CHAIR' && speculation !== 'POULETTE';
// L'indice de consommation repose sur le poids : il n'a pas de sens pour des pondeuses ou des reproducteurs.
const suitLeFcr = (speculation) => !['PONTE', 'REPRO_CHAIR', 'REPRO_PONTE'].includes(speculation);

// Semaine d'élevage depuis le démarrage du lot (ce n'est pas l'âge des oiseaux s'ils sont arrivés déjà âgés).
function semaineDepuisDemarrage(dateDemarrage, aujourdhui = new Date().toISOString().slice(0, 10)) {
  const jours = Math.floor((new Date(aujourdhui) - new Date(String(dateDemarrage).slice(0, 10))) / 86400000);
  return Number.isFinite(jours) && jours >= 0 ? Math.floor(jours / 7) + 1 : null;
}

// Âge des oiseaux aujourd'hui, en semaines révolues : âge à l'arrivée + semaines écoulées. null si l'âge n'a pas été indiqué.
function ageEnSemaines(ageArrivee, dateDemarrage, aujourdhui) {
  if (ageArrivee === null || ageArrivee === undefined || ageArrivee === '') return null;
  const semaine = semaineDepuisDemarrage(dateDemarrage, aujourdhui);
  return semaine === null ? null : Number(ageArrivee) + semaine - 1;
}
const texteAge = (semaines) => (semaines === 0 ? "moins d'une semaine" : `${semaines} semaine${semaines > 1 ? 's' : ''}`);

// L'âge quand il est connu, sinon la semaine comptée depuis le démarrage du lot (sans la confondre avec un âge).
function kpiAge(l) {
  const age = ageEnSemaines(l.age_arrivee_semaines, l.date_demarrage);
  if (age !== null) return `<div class="kpi"><span>Âge</span><b>${texteAge(age)}</b></div>`;
  const semaine = semaineDepuisDemarrage(l.date_demarrage);
  return semaine ? `<div class="kpi"><span>Depuis le démarrage</span><b>semaine ${semaine}</b></div>` : '';
}

// Taux de ponte (%) = œufs d'une journée ÷ effectif actuel. Les saisies d'un même jour sont additionnées ; la moyenne porte
// sur les 7 derniers jours où des œufs ont été saisis. Renvoie null sans donnée.
function tauxDePonte(releves, effectif) {
  if (!(Number(effectif) > 0)) return null;
  const parJour = {};
  releves.forEach((r) => {
    if (r.oeufs_collectes === null || r.oeufs_collectes === undefined) return;
    const jour = String(r.date_releve).slice(0, 10);
    parJour[jour] = (parJour[jour] || 0) + Number(r.oeufs_collectes);
  });
  const jours = Object.keys(parJour).sort().reverse().slice(0, 7);
  if (!jours.length) return null;
  const taux = (oeufs) => Math.round((oeufs / Number(effectif)) * 1000) / 10;
  return {
    dernier: taux(parJour[jours[0]]),
    date: jours[0],
    moyenne: taux(jours.reduce((s, j) => s + parJour[j], 0) / jours.length),
    nbJours: jours.length,
  };
}

function quantiteLabel(secteurNom) {
  return `Quantité initiale (nombre de ${SECTEUR_UNITE[secteurNom] || 'unités'})`;
}

// Planification des cultures (Maraîcher) : date de récolte prévue = démarrage + durée de maturité.
function dateRecoltePrevue(dateDemarrage, dureeMaturiteJours) {
  if (!dateDemarrage || !dureeMaturiteJours) return null;
  const d = new Date(dateDemarrage);
  d.setUTCDate(d.getUTCDate() + Number(dureeMaturiteJours));
  return d.toISOString().slice(0, 10);
}

function joursRestants(dateIso) {
  if (!dateIso) return null;
  const aujourdhui = new Date().toISOString().slice(0, 10);
  const diffMs = new Date(dateIso).getTime() - new Date(aujourdhui).getTime();
  return Math.round(diffMs / 86400000);
}

window.Views.production = {
  async render(container) {
    const user = Api.getUser();
    const [secteurs, lots] = await Promise.all([Api.get('/production/secteurs'), Api.get('/production/lots')]);

    // Les secteurs "Élevage" (parent) et ses sous-secteurs (Bovins/Ovins/Caprins, suivi_individuel)
    // relèvent du module Élevage (suivi animal par animal), pas des lots de production ici.
    const idsParents = new Set(secteurs.filter((s) => s.parent_secteur_id).map((s) => s.parent_secteur_id));
    const secteursAutorises = secteurs.filter(
      (s) => !s.suivi_individuel && !idsParents.has(s.id) && (user.role === 'admin' || !user.secteur_id || s.id === user.secteur_id)
    );

    container.innerHTML = `
      ${offlineBanner()}
      <div class="panel">
        <h2>Lots en cours</h2>
        <p class="desc">${secteursAutorises.length > 0 && secteursAutorises.every((s) => s.nom === SECTEUR_OSTREICULTURE) ? "Touchez « Saisir un relevé » sur une structure pour noter la visite : mortalité, taille, salinité… ; « Historique des saisies » pour tout revoir." : 'Touchez « Saisir un relevé » sur un lot pour noter la journée : mortalité, aliment, poids, taille…'}</p>
        <div class="card-list" id="lots-list"></div>
      </div>

      <details class="panel pliable" ${lots.some((l) => l.statut === 'EN_COURS') ? '' : 'open'}>
        <summary><h2>Nouveau lot de production</h2></summary>
        <p class="desc">Créer un lot, une bande ou un cycle d'élevage.</p>
        <form id="form-lot" class="form-grid" autocomplete="off">
          <label>Secteur
            <select name="secteur_id" id="select-secteur-lot" required>
              ${secteursAutorises
                .map((s) => {
                  const parent = secteurs.find((p) => p.id === s.parent_secteur_id);
                  return `<option value="${s.id}" data-nom="${s.nom}" data-piscicole="${estPiscicole(s.nom, parent?.nom) ? '1' : ''}" data-avicole="${estAvicole(s.nom, parent?.nom) ? '1' : ''}" data-ostreiculture="${s.nom === SECTEUR_OSTREICULTURE ? '1' : ''}">${s.nom}</option>`;
                })
                .join('')}
            </select>
          </label>
          <label id="champ-speculation" class="${secteursAutorises[0] && estAvicole(secteursAutorises[0].nom, secteurs.find((p) => p.id === secteursAutorises[0].parent_secteur_id)?.nom) ? '' : 'hidden'}">Spéculation
            <select name="speculation">${optionsListe(SPECULATIONS_LABEL, 'Non précisée')}</select>
          </label>
          <label id="champ-age" class="${secteursAutorises[0] && estAvicole(secteursAutorises[0].nom, secteurs.find((p) => p.id === secteursAutorises[0].parent_secteur_id)?.nom) ? '' : 'hidden'}">Âge à l'arrivée (semaines, facultatif)
            <input type="number" name="age_arrivee_semaines" min="0" max="150" step="1" placeholder="ex: 0 pour des poussins d'un jour" />
          </label>
          <label>Code du lot
            <input type="text" name="code_lot" placeholder="ex: AVI-2026-07" required />
          </label>
          <label><span id="label-quantite">${quantiteLabel(secteursAutorises[0]?.nom)}</span>
            <input type="number" name="quantite_initiale" min="1" step="1" required />
          </label>
          <label>Date de démarrage
            <input type="date" name="date_demarrage" required />
          </label>
          <label id="champ-culture" class="${secteursAutorises[0]?.nom === 'Maraîcher' ? '' : 'hidden'}">Culture (ex: Tomate)
            <input type="text" name="culture" placeholder="ex: Tomate" />
          </label>
          <label id="champ-duree" class="${secteursAutorises[0]?.nom === 'Maraîcher' ? '' : 'hidden'}">Durée avant récolte (jours)
            <input type="number" name="duree_maturite_jours" min="1" placeholder="ex: 90" />
          </label>
          <label id="champ-espece" class="${secteursAutorises[0] && (secteursAutorises[0].nom === SECTEUR_OSTREICULTURE || estPiscicole(secteursAutorises[0].nom, secteurs.find((p) => p.id === secteursAutorises[0].parent_secteur_id)?.nom)) ? '' : 'hidden'}">Espèce (facultatif)
            <input type="text" name="espece" list="liste-especes" maxlength="100" placeholder="ex: Tilapia, Clarias" value="${secteursAutorises[0]?.nom === SECTEUR_OSTREICULTURE ? 'Crassostrea gasar' : ''}" />
            <datalist id="liste-especes"><option value="Tilapia"></option><option value="Clarias (poisson-chat)"></option><option value="Silure"></option><option value="Carpe"></option><option value="Crassostrea gasar"></option></datalist>
          </label>
          <label id="champ-site" class="${secteursAutorises[0]?.nom === SECTEUR_OSTREICULTURE ? '' : 'hidden'}">Site (zone, bolong, lagune)
            <input type="text" name="site" maxlength="100" placeholder="ex: Bolong de Toubacouta" />
          </label>
          <label id="champ-structure" class="${secteursAutorises[0]?.nom === SECTEUR_OSTREICULTURE ? '' : 'hidden'}">Type de structure
            <select name="type_structure" id="select-structure">${optionsListe(TYPES_STRUCTURE_LABEL)}</select>
            <span class="desc" id="aide-structure">${AIDE_STRUCTURE['']}</span>
          </label>
          <label id="champ-origine" class="${secteursAutorises[0]?.nom === SECTEUR_OSTREICULTURE ? '' : 'hidden'}">Origine des huîtres
            <select name="origine_lot">${optionsListe(ORIGINES_LOT_LABEL)}</select>
          </label>
          <button type="submit">Créer le lot</button>
        </form>
      </details>

      <div class="panel">
        <h2>Lots clôturés</h2>
        <p class="desc">Historique des lots terminés, envoyés à l'abattage ou déclarés perdus.</p>
        <div class="card-list" id="lots-clotures-list"></div>
      </div>

      <div class="panel hidden" id="panel-mouvements">
        <h2>Déplacements de poissons</h2>
        <p class="desc">Historique des passages d'un bassin à l'autre (les plus récents d'abord). Utilisez « Déplacer des poissons » sur la carte d'un bassin pour en ajouter un.</p>
        <div id="mouvements-list"></div>
      </div>

      <div class="panel hidden" id="releve-panel"></div>
    `;

    renderLotsList(container, lots);
    chargerMouvements(container, lots);

    container.querySelector('#select-secteur-lot').addEventListener('change', (e) => {
      const nom = e.target.selectedOptions[0]?.dataset.nom;
      container.querySelector('#label-quantite').textContent = quantiteLabel(nom);
      container.querySelector('#champ-culture').classList.toggle('hidden', nom !== 'Maraîcher');
      container.querySelector('#champ-duree').classList.toggle('hidden', nom !== 'Maraîcher');
      const optionChoisie = e.target.selectedOptions[0];
      container.querySelector('#champ-speculation').classList.toggle('hidden', !optionChoisie?.dataset.avicole);
      container.querySelector('#champ-age').classList.toggle('hidden', !optionChoisie?.dataset.avicole);
      container.querySelector('#champ-espece').classList.toggle('hidden', !optionChoisie?.dataset.piscicole && !optionChoisie?.dataset.ostreiculture);
      ['#champ-site', '#champ-structure', '#champ-origine'].forEach((id) => container.querySelector(id).classList.toggle('hidden', !optionChoisie?.dataset.ostreiculture));
      const champEspece = container.querySelector('#champ-espece input[name="espece"]');
      if (optionChoisie?.dataset.ostreiculture && champEspece && !champEspece.value) champEspece.value = 'Crassostrea gasar';
    });

    container.querySelector('#select-structure')?.addEventListener('change', (e) => {
      container.querySelector('#aide-structure').textContent = AIDE_STRUCTURE[e.target.value] || AIDE_STRUCTURE[''];
    });

    container.querySelector('#form-lot').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await Api.post('/production/lots', {
          secteur_id: Number(fd.get('secteur_id')),
          code_lot: fd.get('code_lot'),
          quantite_initiale: Number(fd.get('quantite_initiale')),
          date_demarrage: fd.get('date_demarrage'),
          culture: fd.get('culture') || null,
          duree_maturite_jours: fd.get('duree_maturite_jours') ? Number(fd.get('duree_maturite_jours')) : null,
          espece: fd.get('espece') || null,
          site: fd.get('site') || null,
          type_structure: fd.get('type_structure') || null,
          origine_lot: fd.get('origine_lot') || null,
          speculation: fd.get('speculation') || null,
          age_arrivee_semaines: fd.get('age_arrivee_semaines') || null,
        });
        showToast('Lot créé avec succès.', 'success');
        window.Views.production.render(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    await updateOfflineBanner(container);
  },
};

// Identifiant unique d'un relevé (voir POST /production/sync). crypto.randomUUID n'existe que dans un contexte sécurisé
// (https) : repli sur un identifiant aléatoire pour ne jamais bloquer la saisie.
function nouvelIdReleve() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  const hex = () => Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  return `${hex()}-${hex()}-${hex()}-${Date.now().toString(16)}`;
}

// Piscicole = le secteur « Piscicole » lui-même ou un de ses sous-secteurs (Éclosion, Élevage larvaire, Prégrossissement…).
const estPiscicole = (nom, nomParent) => nom === 'Piscicole' || nomParent === 'Piscicole';

const LOT_STATUT_BADGE = { EN_COURS: 'ok', ABATTAGE: 'info', TERMINE: 'muted', PERDU: 'danger' };
const LOT_STATUT_LABEL = { EN_COURS: 'En cours', ABATTAGE: 'Abattage', TERMINE: 'Terminé', PERDU: 'Perdu' };

// Unité de l'effectif d'un lot (« sujets », « plants »…), pour ne jamais afficher un nombre nu.
function uniteLot(l) {
  if (SECTEUR_UNITE[l.secteur_nom]) return SECTEUR_UNITE[l.secteur_nom];
  return estPiscicole(l.secteur_nom, l.secteur_parent_nom) ? 'poissons' : '';
}

function lotDataAttr(l) {
  return JSON.stringify({ id: l.id, code_lot: l.code_lot, secteur_nom: l.secteur_nom, statut: l.statut, speculation: l.speculation, age_arrivee: l.age_arrivee_semaines, effectif: l.quantite_initiale }).replace(/'/g, '&#39;');
}

function renderLotsList(container, lots) {
  const list = container.querySelector('#lots-list');
  const listClotures = container.querySelector('#lots-clotures-list');
  const actifs = lots.filter((l) => l.statut === 'EN_COURS');
  const clotures = lots.filter((l) => l.statut !== 'EN_COURS');

  if (actifs.length === 0) {
    list.innerHTML = '<div class="empty">Aucun lot en cours.</div>';
  } else {
    list.innerHTML = actifs
      .map((l) => {
        const recolte = l.secteur_nom === 'Maraîcher' ? dateRecoltePrevue(l.date_demarrage, l.duree_maturite_jours) : null;
        const restants = joursRestants(recolte);
        let badgeRecolte = '';
        if (recolte) {
          const classe = restants < 0 ? 'danger' : restants <= 7 ? 'warn' : 'muted';
          const texte = restants < 0 ? `en retard de ${Math.abs(restants)}j` : restants === 0 ? "aujourd'hui" : `dans ${restants}j`;
          badgeRecolte = `<div class="kpi"><span>Récolte prévue</span><b><span class="badge ${classe}">${fmtDate(recolte)} · ${texte}</span></b></div>`;
        }
        const optionFin = l.secteur_nom === 'Avicole' ? `<option value="ABATTAGE">Envoyé à l'abattage</option>` : `<option value="TERMINE">Terminé (récolté/vendu)</option>`;
        return `
        <div class="lot-card">
          <div class="lot-entete">
            <div class="code">${esc(l.code_lot)}${l.culture ? ` — ${esc(l.culture)}` : ''}</div>
            <span class="tag-secteur">${esc(l.secteur_nom)}</span>
          </div>
          <div class="meta">Démarré le ${fmtDate(l.date_demarrage)} · ${LOT_STATUT_LABEL[l.statut] || esc(l.statut)}</div>
          <div class="kpi kpi-grand"><span>${l.secteur_nom === 'Maraîcher' ? 'Nombre de plants' : 'Effectif actuel'}</span><b>${fmt(l.quantite_initiale)}${uniteLot(l) ? `<span class="unit">${uniteLot(l)}</span>` : ''}</b></div>
          ${estPiscicole(l.secteur_nom, l.secteur_parent_nom) && Number(l.quantite_initiale) === 0 ? '<div class="kpi"><span>État</span><b><span class="badge muted">Bassin vide</span></b></div>' : ''}
          ${l.speculation ? `<div class="kpi"><span>Spéculation</span><b>${esc(SPECULATIONS_LABEL[l.speculation] || l.speculation)}</b></div>` : ''}
          ${estAvicole(l.secteur_nom, l.secteur_parent_nom) ? kpiAge(l) : ''}
          ${l.espece ? `<div class="kpi"><span>Espèce</span><b>${esc(l.espece)}</b></div>` : ''}
          ${l.site ? `<div class="kpi"><span>Site</span><b>${esc(l.site)}</b></div>` : ''}
          ${l.type_structure ? `<div class="kpi"><span>Structure</span><b>${esc(TYPES_STRUCTURE_LABEL[l.type_structure] || l.type_structure)}</b></div>` : ''}
          ${badgeRecolte}
          <button class="lot-action" data-lot='${lotDataAttr(l)}'>
            Saisir un relevé
          </button>
          <button class="secondary btn-historique-lot" style="margin-top:6px;width:100%" data-lot='${lotDataAttr(l)}'>
            Historique des saisies
          </button>
          <button class="secondary btn-modifier-lot" style="margin-top:6px;width:100%" data-lot-id="${l.id}" data-quantite="${l.quantite_initiale}" data-date="${l.date_demarrage ? String(l.date_demarrage).slice(0, 10) : ''}" data-espece="${esc(l.espece || '')}" data-piscicole="${estPiscicole(l.secteur_nom, l.secteur_parent_nom) ? '1' : ''}" data-avicole="${estAvicole(l.secteur_nom, l.secteur_parent_nom) ? '1' : ''}" data-speculation="${esc(l.speculation || '')}" data-age="${l.age_arrivee_semaines ?? ''}">
            Modifier
          </button>
          ${
            estPiscicole(l.secteur_nom, l.secteur_parent_nom)
              ? `<button class="secondary btn-deplacer-lot" style="margin-top:6px;width:100%" data-lot-id="${l.id}">Déplacer des poissons</button>`
              : ''
          }
          <div class="cloture-ligne">
            <select class="select-cloture" data-lot-id="${l.id}">
              ${optionFin}
              <option value="PERDU">Perdu (échec/mortalité totale)</option>
            </select>
            <button class="secondary btn-cloturer" data-lot-id="${l.id}">Clôturer</button>
          </div>
        </div>
      `;
      })
      .join('');
  }

  listClotures.innerHTML = clotures.length
    ? clotures
        .map(
          (l) => `
        <div class="lot-card">
          <span class="tag-secteur">${esc(l.secteur_nom)}</span>
          <span class="badge ${LOT_STATUT_BADGE[l.statut] || 'muted'}" style="float:right">${LOT_STATUT_LABEL[l.statut] || esc(l.statut)}</span>
          <div class="code" style="margin-top:8px">${esc(l.code_lot)}${l.culture ? ` — ${esc(l.culture)}` : ''}${l.est_demo ? ' <span class="badge info">Démo</span>' : ''}</div>
          <div class="meta">Démarré le ${fmtDate(l.date_demarrage)}</div>
          <div class="kpi"><span>${l.secteur_nom === 'Maraîcher' ? 'Nombre de plants' : 'Effectif final'}</span><b>${fmt(l.quantite_initiale)}</b></div>
          ${l.espece ? `<div class="kpi"><span>Espèce</span><b>${esc(l.espece)}</b></div>` : ''}
          <button class="secondary" style="margin-top:10px;width:100%" data-lot='${lotDataAttr(l)}'>
            Voir l'historique
          </button>
          ${l.est_demo ? '<button class="secondary btn-supprimer-demo" style="margin-top:6px;width:100%">Supprimer cette démo</button>' : ''}
        </div>
      `
        )
        .join('')
    : '<div class="empty">Aucun lot clôturé.</div>';

  // Ferme démo d'un essai (lot marqué « Démo ») : suppression en un clic, après confirmation. Ne touche à aucune donnée réelle.
  container.querySelectorAll('button.btn-supprimer-demo').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const values = await Modal.open('Supprimer la ferme démo ?', [
        { name: 'confirmer', label: 'Tapez "OUI" pour confirmer (vos propres lots ne sont pas touchés)', type: 'text', value: '' },
      ]);
      if (!values || values.confirmer.trim().toUpperCase() !== 'OUI') return;
      try {
        await Api.del('/essai/demo');
        showToast('Démo supprimée.', 'success');
        window.Views.production.render(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  container.querySelectorAll('button[data-lot]').forEach((btn) => {
    // « Historique des saisies » et « Voir l'historique » : le panneau s'ouvre directement sur le tableau des relevés.
    const versHistorique = btn.classList.contains('btn-historique-lot') || btn.textContent.trim() === "Voir l'historique";
    btn.addEventListener('click', () => openRelevePanel(container, JSON.parse(btn.dataset.lot), versHistorique ? { ancre: '#historique-releves' } : {}));
  });

  container.querySelectorAll('button.btn-modifier-lot').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const champs = [
        { name: 'quantite_initiale', label: 'Effectif / quantité', type: 'number', value: btn.dataset.quantite },
        { name: 'date_demarrage', label: 'Date de démarrage', type: 'date', value: btn.dataset.date },
      ];
      // Bassin piscicole : l'espèce actuellement dedans (vide = bassin vide ou espèce inconnue).
      if (btn.dataset.piscicole) champs.push({ name: 'espece', label: 'Espèce dans ce bassin (vide = aucune)', type: 'text', value: btn.dataset.espece });
      if (btn.dataset.avicole) {
        champs.push({
          name: 'speculation',
          label: 'Spéculation',
          type: 'select',
          value: btn.dataset.speculation,
          options: [{ value: '', label: 'Non précisée' }, ...Object.entries(SPECULATIONS_LABEL).map(([value, label]) => ({ value, label }))],
        });
        champs.push({ name: 'age_arrivee_semaines', label: "Âge à l'arrivée (semaines, vide = non précisé)", type: 'number', value: btn.dataset.age });
      }
      const values = await Modal.open('Modifier le lot', champs);
      if (!values) return;
      try {
        await Api.put(`/production/lots/${btn.dataset.lotId}`, values);
        showToast('Lot mis à jour.', 'success');
        window.Views.production.render(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  container.querySelectorAll('button.btn-deplacer-lot').forEach((btn) => {
    btn.addEventListener('click', () => ouvrirDeplacement(container, lots, Number(btn.dataset.lotId)));
  });

  container.querySelectorAll('button.btn-cloturer').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const select = container.querySelector(`.select-cloture[data-lot-id="${btn.dataset.lotId}"]`);
      const confirmation = await Modal.open('Clôturer ce lot ?', [
        { name: 'confirmer', label: `Tapez "OUI" pour confirmer (statut : ${select.selectedOptions[0].textContent})`, type: 'text', value: '' },
      ]);
      if (!confirmation || confirmation.confirmer.trim().toUpperCase() !== 'OUI') return;
      try {
        await Api.put(`/production/lots/${btn.dataset.lotId}/statut`, { statut: select.value });
        showToast('Lot clôturé.', 'success');
        window.Views.production.render(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

const poissons = (n) => `${fmt(n)} poisson${Number(n) > 1 ? 's' : ''}`;

// « Déplacer des poissons » : d'un bassin (la carte cliquée) vers un autre bassin piscicole en cours. Les bassins
// gardent leur type ; ce sont les poissons — et leur espèce — qui changent de bassin.
async function ouvrirDeplacement(container, lots, sourceId) {
  const source = lots.find((l) => l.id === sourceId);
  if (!source) return;
  const effectif = Number(source.quantite_initiale) || 0;
  if (effectif <= 0) {
    showToast(`Le bassin ${source.code_lot} est vide : il n'y a aucun poisson à déplacer.`, 'error');
    return;
  }
  const destinations = lots
    .filter((l) => l.id !== sourceId && l.statut === 'EN_COURS' && estPiscicole(l.secteur_nom, l.secteur_parent_nom))
    .sort((a, b) => String(a.code_lot).localeCompare(String(b.code_lot), 'fr', { numeric: true }));
  if (destinations.length === 0) {
    showToast("Aucun autre bassin piscicole en cours : créez d'abord le bassin d'arrivée.", 'error');
    return;
  }
  const values = await Modal.open(`Déplacer des poissons depuis ${source.code_lot}${source.espece ? ` (${source.espece})` : ''}`, [
    {
      name: 'lot_destination_id',
      label: "Bassin d'arrivée",
      type: 'select',
      options: destinations.map((l) => ({
        value: l.id,
        label: `${l.code_lot} · ${l.secteur_nom} · ${Number(l.quantite_initiale) > 0 ? `${poissons(l.quantite_initiale)}${l.espece ? ` ${l.espece}` : ''}` : 'vide'}`,
      })),
    },
    { name: 'quantite', label: `Nombre de poissons déplacés (maximum ${fmt(effectif)})`, type: 'number', value: String(effectif) },
    { name: 'date_mouvement', label: 'Date du déplacement', type: 'date', value: new Date().toISOString().slice(0, 10) },
    { name: 'notes', label: 'Note (facultatif)', type: 'text', value: '' },
  ]);
  if (!values) return;
  try {
    const res = await Api.post('/production/mouvements', {
      lot_source_id: sourceId,
      lot_destination_id: Number(values.lot_destination_id),
      quantite: Number(values.quantite),
      date_mouvement: values.date_mouvement || undefined,
      notes: values.notes || undefined,
    });
    showToast(`${poissons(res.mouvement.quantite)} déplacé${Number(res.mouvement.quantite) > 1 ? 's' : ''} de ${res.source.code_lot} vers ${res.destination.code_lot}.`, 'success');
    if (res.avertissement) showToast(res.avertissement, 'error');
    window.Views.production.render(container);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Historique des déplacements : affiché seulement s'il existe des bassins piscicoles ou des mouvements.
async function chargerMouvements(container, lots) {
  const panel = container.querySelector('#panel-mouvements');
  const zone = container.querySelector('#mouvements-list');
  if (!panel || !zone) return;
  const aDesBassins = lots.some((l) => estPiscicole(l.secteur_nom, l.secteur_parent_nom));
  let mouvements = [];
  try {
    mouvements = await Api.get('/production/mouvements?limit=30');
  } catch (err) {
    mouvements = [];
  }
  if (!aDesBassins && mouvements.length === 0) return;
  panel.classList.remove('hidden');
  zone.innerHTML = mouvements.length
    ? `<table>
        <thead><tr><th>Date</th><th>De</th><th>Vers</th><th class="num">Poissons</th><th>Espèce</th><th>Note</th><th>Par</th></tr></thead>
        <tbody>${mouvements
          .map(
            (m) => `<tr>
          <td>${fmtDate(m.date_mouvement)}</td>
          <td>${esc(m.source_code)} <span class="desc">(${esc(m.source_secteur)})</span></td>
          <td>${esc(m.destination_code)} <span class="desc">(${esc(m.destination_secteur)})</span></td>
          <td class="num">${fmt(m.quantite)}</td>
          <td>${esc(m.espece || '-')}</td>
          <td>${esc(m.notes || '')}</td>
          <td>${esc(m.auteur || '')}</td>
        </tr>`
          )
          .join('')}</tbody>
      </table>`
    : '<div class="empty">Aucun déplacement enregistré.</div>';
}

async function openRelevePanel(container, lot, options = {}) {
  const panel = container.querySelector('#releve-panel');
  panel.classList.remove('hidden');
  panel.innerHTML = '<div class="empty">Chargement…</div>';
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });

  const estOstrei = lot.secteur_nom === SECTEUR_OSTREICULTURE;
  const [releves, fcr, synthese, recoltes] = await Promise.all([
    Api.get(`/production/releves?lot_id=${lot.id}`),
    lot.secteur_nom !== 'Maraîcher' && !estOstrei ? Api.get(`/production/lots/${lot.id}/fcr`) : Promise.resolve(null),
    estOstrei ? Api.get(`/production/lots/${lot.id}/ostreiculture`).catch(() => null) : Promise.resolve(null),
    estOstrei ? Api.get(`/production/lots/${lot.id}/recoltes`).catch(() => []) : Promise.resolve([]),
  ]);

  const courbePoints = releves
    .filter((r) => Number(r.poids_moyen_g) > 0)
    .map((r) => ({ date: r.date_releve, value: Number(r.poids_moyen_g) }))
    .reverse(); // l'API renvoie les relevés du plus récent au plus ancien ; la courbe se lit chronologiquement

  const courbeTaille = releves
    .filter((r) => Number(r.taille_moyenne_cm) > 0)
    .map((r) => ({ date: r.date_releve, value: Number(r.taille_moyenne_cm) }))
    .reverse();

  const champsSecteur = estOstrei
    ? `
        ${numberStepperHTML('Taille moyenne (cm)', 'taille_moyenne_cm', { step: 0.5, min: 0 })}
        ${numberStepperHTML('Huîtres mesurées (échantillon)', 'nb_mesures', { step: 5, min: 0, entier: true })}
        <label>Salinité de l'eau (‰)<input type="number" step="any" inputmode="decimal" name="salinite_ppt" /></label>
        <label>Température eau (°C)<input type="number" step="any" inputmode="decimal" name="temperature_eau" /></label>
        ${numberStepperHTML('Naissain capté', 'naissain_capte', { step: 10, min: 0, entier: true })}
        <fieldset class="groupe-cases"><legend>Entretien effectué</legend>
          ${Object.entries(ENTRETIEN_LABEL).map(([v, l]) => `<label class="essai-choix"><input type="checkbox" name="entretien" value="${v}" /><span>${l}</span></label>`).join('')}
        </fieldset>
      `
    : lot.secteur_nom === 'Piscicole'
      ? `
        ${numberStepperHTML('Taille moyenne (cm)', 'taille_moyenne_cm', { step: 0.5, min: 0 })}
        <label>Température eau (°C)<input type="number" step="any" inputmode="decimal" name="temperature_eau" /></label>
        <label>pH eau<input type="number" step="any" inputmode="decimal" name="ph_eau" /></label>
      `
      : lot.secteur_nom === 'Maraîcher'
      ? `
        <label>Intrants utilisés<input type="text" name="intrants_utilises" placeholder="ex: NPK 20kg" /></label>
        ${numberStepperHTML('Récolte du jour (kg)', 'quantite_recoltee_kg', { step: 0.5, min: 0 })}
      `
      : lot.secteur_nom === 'Avicole' && saisitDesOeufs(lot.speculation)
      ? `${numberStepperHTML('Œufs collectés (jour)', 'oeufs_collectes', { step: 1, min: 0, entier: true })}`
      : '';

  const ponte = lot.speculation === 'PONTE' ? tauxDePonte(releves, lot.effectif) : null;

  panel.innerHTML = `
    <div class="panel-row">
      <h2>${esc(lot.code_lot)} — ${esc(lot.secteur_nom)}${lot.speculation ? ` · ${esc(SPECULATIONS_LABEL[lot.speculation] || lot.speculation)}` : ''}</h2>
      <button class="secondary" id="close-releve">Fermer</button>
    </div>

    ${estOstrei && synthese ? blocSyntheseOstreicole(synthese) : ''}
    ${
      ponte
        ? `<div class="pill-row">
            <span class="pill">Taux de ponte : <b>${fmt(ponte.dernier)} %</b> (le ${fmtDate(ponte.date)})</span>
            <span class="pill">Moyenne sur ${ponte.nbJours} jour(s) saisi(s) : ${fmt(ponte.moyenne)} %</span>
            <span class="pill">Calculé sur l'effectif actuel</span>
          </div>`
        : ''
    }

    ${
      fcr
        ? `<div class="pill-row">
            ${suitLeFcr(lot.speculation) ? `<span class="pill">FCR (indice de consommation) : <b>${fcr.fcr ?? 'N/A'}</b></span>` : ''}
            <span class="pill">Aliment cumulé : ${fmt(fcr.total_aliment_kg)} kg</span>
            <span class="pill">Poids moyen : ${fmt(fcr.poids_moyen_g)} g</span>
          </div>`
        : ''
    }

    ${
      lot.secteur_nom !== 'Maraîcher' && courbePoints.length >= 2
        ? `<div style="margin-top:14px">
            <div class="desc" style="margin-bottom:4px">Courbe de croissance (poids moyen, g)</div>
            ${lineChartSvg(courbePoints, { unit: 'g' })}
          </div>`
        : ''
    }

    ${
      (lot.secteur_nom === 'Piscicole' || estOstrei) && courbeTaille.length >= 2
        ? `<div style="margin-top:14px">
            <div class="desc" style="margin-bottom:4px">Courbe de croissance (taille moyenne, cm)</div>
            ${lineChartSvg(courbeTaille, { color: 'var(--sahel-900)', unit: 'cm' })}
          </div>`
        : ''
    }

    <div id="bilan-lot" style="margin-top:16px"></div>

    ${estOstrei ? blocRecoltesOstreicoles(lot, recoltes) : ''}

    ${
      lot.statut && lot.statut !== 'EN_COURS'
        ? `<p class="desc" style="margin-top:16px">Ce lot est clôturé (${esc(LOT_STATUT_LABEL[lot.statut] || lot.statut)}) : aucun nouveau relevé ne peut être ajouté.</p>`
        : `<form id="form-releve" class="form-grid form-grid-releve" autocomplete="off" style="margin-top:16px">
      <label>Date<input type="date" name="date_releve" required value="${new Date().toISOString().slice(0, 10)}" /></label>
      ${
        lot.secteur_nom === 'Maraîcher'
          ? ''
          : `${numberStepperHTML('Mortalité', 'mortalite', { step: 1, min: 0, entier: true, hint: `Déduite automatiquement de l'effectif ${lot.secteur_nom === 'Avicole' ? 'du lot' : estOstrei ? 'de la structure' : 'du bassin'}.` })}
      ${estOstrei ? '' : numberStepperHTML('Conso. aliment (kg)', 'conso_aliment_kg', { step: 0.5, min: 0 })}
      ${numberStepperHTML('Poids moyen (g)', 'poids_moyen_g', { step: 10, min: 0 })}`
      }
      ${champsSecteur}
      <label>Notes<input type="text" name="notes" /></label>
      <button type="submit">Enregistrer</button>
    </form>`
    }

    ${
      lot.secteur_nom === 'Maraîcher'
        ? `<table id="historique-releves" style="margin-top:18px">
      <thead><tr><th>Date</th><th>Intrants utilisés</th><th>Récolte (kg)</th><th>Notes</th></tr></thead>
      <tbody>
        ${
          releves.length
            ? releves
                .map(
                  (r) => `<tr>
                    <td>${fmtDate(r.date_releve)}</td>
                    <td>${r.intrants_utilises ? esc(r.intrants_utilises) : '-'}</td>
                    <td class="num">${r.quantite_recoltee_kg ? fmt(r.quantite_recoltee_kg) : '-'}</td>
                    <td>${r.notes ? esc(r.notes) : '-'}</td>
                  </tr>`
                )
                .join('')
            : '<tr><td colspan="4" class="empty">Aucun relevé.</td></tr>'
        }
      </tbody>
    </table>`
        : estOstrei
        ? `<table id="historique-releves" style="margin-top:18px">
      <thead><tr><th>Date</th><th>Mortalité</th><th>Taille (cm)</th><th>Salinité (‰)</th><th>Autres</th></tr></thead>
      <tbody>
        ${
          releves.length
            ? releves
                .map(
                  (r) => `<tr>
                    <td>${fmtDate(r.date_releve)}</td>
                    <td class="num">${fmt(r.mortalite)}</td>
                    <td class="num">${r.taille_moyenne_cm ? fmt(r.taille_moyenne_cm) : '-'}</td>
                    <td class="num">${r.salinite_ppt ? fmt(r.salinite_ppt) : '-'}</td>
                    <td>${[r.temperature_eau ? `${r.temperature_eau}°C` : '', r.naissain_capte ? `${fmt(r.naissain_capte)} naissains` : '', r.entretien ? r.entretien.split(',').map((e) => ENTRETIEN_LABEL[e] || e).join(', ') : ''].filter(Boolean).join(' · ')}</td>
                  </tr>`
                )
                .join('')
            : '<tr><td colspan="5" class="empty">Aucun relevé.</td></tr>'
        }
      </tbody>
    </table>`
        : `<table id="historique-releves" style="margin-top:18px">
      <thead><tr><th>Date</th><th>Mortalité</th><th>Aliment (kg)</th><th>Poids (g)</th><th>Taille (cm)</th><th>Autres</th></tr></thead>
      <tbody>
        ${
          releves.length
            ? releves
                .map(
                  (r) => `<tr>
                    <td>${fmtDate(r.date_releve)}</td>
                    <td class="num">${fmt(r.mortalite)}</td>
                    <td class="num">${fmt(r.conso_aliment_kg)}</td>
                    <td class="num">${fmt(r.poids_moyen_g)}</td>
                    <td class="num">${r.taille_moyenne_cm ? fmt(r.taille_moyenne_cm) : '-'}</td>
                    <td>${[r.temperature_eau ? `${r.temperature_eau}°C` : '', r.ph_eau ? `pH ${r.ph_eau}` : '', r.quantite_recoltee_kg ? `${r.quantite_recoltee_kg}kg récoltés` : '', r.oeufs_collectes ? `${fmt(r.oeufs_collectes)} œufs` : ''].filter(Boolean).join(' · ')}</td>
                  </tr>`
                )
                .join('')
            : '<tr><td colspan="6" class="empty">Aucun relevé.</td></tr>'
        }
      </tbody>
    </table>`
    }
  `;

  panel.querySelector('#close-releve').addEventListener('click', () => panel.classList.add('hidden'));
  // Le panneau s'ouvre en bas de la page : on y amène l'écran, et directement sur le tableau (ou la section) demandé.
  (options.ancre ? panel.querySelector(options.ancre) || panel : panel).scrollIntoView({ behavior: 'smooth', block: 'start' });
  chargerBilanLot(panel, lot);
  if (estOstrei) attacherRecoltesOstreicoles(container, panel, lot);

  const formReleve = panel.querySelector('#form-releve');
  if (!formReleve) return;

  // Identifiant unique de CE relevé, créé une seule fois par formulaire et conservé tant qu'il n'est pas envoyé avec
  // succès : si la réponse se perd et que l'on renvoie (ou que la file hors ligne rejoue), le serveur reconnaît le
  // relevé et ne le compte pas deux fois (mortalité, aliment, œufs). Un nouveau relevé reçoit un nouvel identifiant.
  let idReleve = nouvelIdReleve();

  formReleve.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const releve = {
      client_id: idReleve,
      lot_id: lot.id,
      date_releve: fd.get('date_releve'),
      mortalite: Number(fd.get('mortalite') || 0),
      conso_aliment_kg: Number(fd.get('conso_aliment_kg') || 0),
      poids_moyen_g: Number(fd.get('poids_moyen_g') || 0),
      taille_moyenne_cm: fd.get('taille_moyenne_cm') ? Number(fd.get('taille_moyenne_cm')) : null,
      temperature_eau: fd.get('temperature_eau') ? Number(fd.get('temperature_eau')) : null,
      ph_eau: fd.get('ph_eau') ? Number(fd.get('ph_eau')) : null,
      intrants_utilises: fd.get('intrants_utilises') || null,
      quantite_recoltee_kg: fd.get('quantite_recoltee_kg') ? Number(fd.get('quantite_recoltee_kg')) : null,
      oeufs_collectes: fd.get('oeufs_collectes') ? Number(fd.get('oeufs_collectes')) : null,
      salinite_ppt: fd.get('salinite_ppt') ? Number(fd.get('salinite_ppt')) : null,
      naissain_capte: fd.get('naissain_capte') ? Number(fd.get('naissain_capte')) : null,
      nb_mesures: fd.get('nb_mesures') ? Number(fd.get('nb_mesures')) : null,
      entretien: fd.getAll('entretien'),
      notes: fd.get('notes') || null,
    };

    const hors_ligne = isOfflineMode() || !navigator.onLine;
    if (hors_ligne) {
      await OfflineQueue.ajouter({
        method: 'POST',
        path: '/production/sync',
        body: { releves: [releve] },
        label: `Relevé ${lot.code_lot} — ${releve.date_releve}`,
      });
      showToast('Hors ligne : relevé gardé sur cet appareil. Il sera envoyé dès le retour du réseau.', 'warn');
      await updateOfflineBanner(container);
      e.target.reset();
      idReleve = nouvelIdReleve(); // le relevé en file garde SON identifiant ; le suivant en aura un autre
      return;
    }

    try {
      await Api.post('/production/sync', { releves: [releve] });
      showToast('Relevé synchronisé.', 'success');
      // la mortalité saisie change l'effectif : on rafraîchit les cartes de lots sans quitter l'écran
      try {
        renderLotsList(container, await Api.get('/production/lots'));
      } catch (err) {
        /* les cartes se mettront à jour à la prochaine ouverture de l'écran */
      }
      openRelevePanel(container, lot, { ancre: '#historique-releves' });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function offlineBanner() {
  return `<div class="offline-banner" id="offline-banner"></div>`;
}

// `rafraichir` (facultatif) : ce qu'il faut réafficher après une synchronisation réussie — l'écran Production par défaut,
// ou celui qui prête le bandeau (ex. Élevage).
async function updateOfflineBanner(container, rafraichir) {
  const banner = container.querySelector('#offline-banner');
  if (!banner) return;
  const q = await OfflineQueue.lire();
  const offline = isOfflineMode() || !navigator.onLine;

  banner.classList.remove('hidden');
  banner.innerHTML = `
    <span>
      ${offline ? '<strong>Hors ligne.</strong> Vos relevés sont gardés sur cet appareil et partiront dès le retour du réseau.' : '<strong>En ligne.</strong>'}
      ${q.length ? ` ${q.length} action(s) en attente d'envoi.` : ''}
    </span>
    <span style="display:flex;gap:8px;align-items:center">
      <label style="flex-direction:row;align-items:center;gap:6px;font-size:13px">
        <input type="checkbox" id="toggle-offline" style="width:auto" ${isOfflineMode() ? 'checked' : ''} /> Simuler hors-ligne
      </label>
      ${q.length ? `<button id="btn-sync-now">Synchroniser maintenant</button>` : ''}
    </span>
  `;
  banner.querySelector('#toggle-offline').addEventListener('change', async (e) => {
    localStorage.setItem(OFFLINE_MODE_KEY, e.target.checked ? '1' : '0');
    await updateOfflineBanner(container, rafraichir);
  });
  const syncBtn = banner.querySelector('#btn-sync-now');
  if (syncBtn) {
    syncBtn.addEventListener('click', async () => {
      const { reussies } = await OfflineQueue.synchroniser();
      if (reussies > 0) {
        showToast(`${reussies} action(s) hors ligne envoyée(s).`, 'success');
        // les effectifs changent avec les relevés envoyés
        await (rafraichir ? rafraichir() : window.Views.production.render(container));
        return;
      }
      await updateOfflineBanner(container, rafraichir);
    });
  }
}

// Pas de listener 'online' local ici : app.js synchronise déjà globalement la file partagée
// (OfflineQueue) à la reconnexion et périodiquement, quelle que soit la vue affichée.

// ---- Bilan du lot (migration-36) : ce que ce lot rapporte ------------------------------------------------------------------
// Ventes rattachées au lot (choisies sur la ligne de commande) − aliment (kg des relevés × prix du kg saisi ici) − autres coûts
// saisis ici. Visible de l'administrateur et du comptable seulement (montants). Pour l'instant réservé aux lots Avicole, dont la
// logique (poussins, aliment, sujets vendus) est celle du bilan.
const CATEGORIES_COUT_LOT = ['Poussins', 'Vétérinaire', "Main d'œuvre", 'Transport', 'Autre'];
// Ce que l'éleveur a acheté pour ce lot. La catégorie ENREGISTRÉE reste « Poussins » (contrainte en base) : seul le libellé
// affiché s'adapte. Des pondeuses achetées prêtes à pondre sont des poulettes, pas des poussins.
const AGE_POULETTE_SEMAINES = 8;
function libelleAchatOiseaux(speculation, ageArrivee) {
  if (ageArrivee !== null && ageArrivee !== undefined && ageArrivee !== '') return Number(ageArrivee) >= AGE_POULETTE_SEMAINES ? 'Poulettes' : 'Poussins';
  return ['PONTE', 'REPRO_CHAIR', 'REPRO_PONTE'].includes(speculation) ? 'Poussins ou poulettes' : 'Poussins';
}
const libelleCategorie = (categorie, achat) => (categorie === 'Poussins' ? achat : categorie);
const MANQUES_LIBELLES = {
  prix_aliment: "le prix du kg d'aliment",
  ventes: "aucune vente rattachée à ce lot (choisissez le lot sur la ligne de commande)",
};

function ligneBilan(libelle, montant, { signe = '', fort = false, note = '' } = {}) {
  const valeur = montant === null ? '<span class="desc">à renseigner</span>' : `${signe}${fmt(Math.abs(montant))} FCFA`;
  return `<tr${fort ? ' style="font-weight:700"' : ''}><td>${libelle}${note ? ` <span class="desc">${note}</span>` : ''}</td><td class="num">${valeur}</td></tr>`;
}

async function chargerBilanLot(panel, lot) {
  const role = Api.getUser()?.role;
  const zone = panel.querySelector('#bilan-lot');
  if (!zone || lot.secteur_nom !== 'Avicole' || !['admin', 'comptable'].includes(role)) return;

  const achat = libelleAchatOiseaux(lot.speculation, lot.age_arrivee);
  const libelleManque = (m) => (m === 'poussins' ? `le coût d'achat des ${achat.toLowerCase()}` : MANQUES_LIBELLES[m]);

  async function afficher() {
    let b;
    try {
      b = await Api.get(`/production/lots/${lot.id}/bilan`);
    } catch (err) {
      zone.innerHTML = `<p class="desc">Bilan indisponible : ${esc(err.message)}</p>`;
      return;
    }
    const lignesCouts = b.couts.lignes
      .map(
        (c) => `<tr>
          <td>${esc(libelleCategorie(c.categorie, achat))}${c.libelle ? ` — ${esc(c.libelle)}` : ''} <span class="desc">${fmtDate(c.date_cout)}</span></td>
          <td class="num">${fmt(c.montant)} FCFA</td>
          <td><button class="secondary btn-supprimer-cout" data-cout="${c.id}" title="Supprimer ce coût">×</button></td>
        </tr>`
      )
      .join('');
    const margePositive = b.marge >= 0;
    zone.innerHTML = `
      <div class="panel" style="margin-bottom:0">
        <div class="panel-row"><h2>Bilan du lot</h2>${b.lot.est_demo ? '<span class="badge info">Démo</span>' : ''}</div>
        ${
          b.complet
            ? ''
            : `<p class="desc" style="color:var(--warn)">Bilan incomplet — il manque : ${b.manques.map(libelleManque).join(' ; ')}. La marge ci-dessous est provisoire.</p>`
        }
        <table>
          <tbody>
            ${ligneBilan('Ventes rattachées au lot', b.ventes.total, { fort: true, note: b.ventes.nb_lignes ? `${fmt(b.ventes.sujets_vendus)} sujets vendus · ${b.ventes.nb_lignes} ligne(s)` : '' })}
            ${ligneBilan('Aliment', b.aliment.cout, { signe: '− ', note: `${fmt(b.aliment.kg)} kg${b.aliment.prix_kg !== null ? ` × ${fmt(b.aliment.prix_kg)} FCFA/kg` : ''}` })}
            ${Object.entries(b.couts.par_categorie)
              .filter(([, v]) => v > 0)
              .map(([cat, v]) => ligneBilan(esc(libelleCategorie(cat, achat)), v, { signe: '− ' }))
              .join('')}
            <tr style="font-weight:700;border-top:2px solid var(--border)">
              <td>Marge ${b.marge_pct !== null ? `<span class="desc">(${fmt(b.marge_pct)} % des ventes${b.marge_par_sujet !== null ? ` · ${fmt(b.marge_par_sujet)} FCFA par sujet vendu` : ''})</span>` : ''}</td>
              <td class="num" style="color:var(--${margePositive ? 'success' : 'danger'})">${margePositive ? '+' : '−'}${fmt(Math.abs(b.marge))} FCFA</td>
            </tr>
          </tbody>
        </table>
        ${
          b.ventes.nb_lignes
            ? `<p class="desc" style="margin:10px 0 0">Encaissé à ce jour : <b>${fmt(b.ventes.encaisse)} FCFA</b>${b.ventes.reste_a_encaisser > 0.5 ? ` · reste à encaisser : <b>${fmt(b.ventes.reste_a_encaisser)} FCFA</b>` : ' (tout est payé)'} · en poche après coûts : <b style="color:var(--${b.tresorerie >= 0 ? 'success' : 'danger'})">${b.tresorerie >= 0 ? '+' : '−'}${fmt(Math.abs(b.tresorerie))} FCFA</b></p>`
            : ''
        }

        <details style="margin-top:12px">
          <summary>Saisir les prix et les coûts</summary>
          <form id="form-prix-aliment" class="form-grid" style="margin-top:10px" autocomplete="off">
            <label>Prix moyen du kg d'aliment (FCFA)<input type="number" min="0" step="any" inputmode="decimal" name="prix_aliment_kg" value="${b.aliment.prix_kg ?? ''}" placeholder="ex : 580 (sac de 25 kg à 14 500)" /></label>
            <button type="submit" class="secondary">Enregistrer le prix</button>
          </form>
          <form id="form-cout" class="form-grid" style="margin-top:10px" autocomplete="off">
            <label>Type de coût<select name="categorie">${CATEGORIES_COUT_LOT.map((c) => `<option value="${esc(c)}">${esc(libelleCategorie(c, achat))}</option>`).join('')}</select></label>
            <label>Précision (facultatif)<input type="text" name="libelle" maxlength="150" placeholder="ex : 2 000 ${achat === 'Poussins ou poulettes' ? 'sujets' : achat.toLowerCase()}" /></label>
            <label>Montant (FCFA)<input type="number" name="montant" min="0" step="any" inputmode="decimal" required /></label>
            <label>Date<input type="date" name="date_cout" value="${new Date().toISOString().slice(0, 10)}" /></label>
            <button type="submit">Ajouter ce coût</button>
          </form>
          ${lignesCouts ? `<table style="margin-top:10px"><tbody>${lignesCouts}</tbody></table>` : ''}
        </details>
      </div>
    `;

    zone.querySelector('#form-prix-aliment').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await Api.put(`/production/lots/${lot.id}/prix-aliment`, { prix_aliment_kg: new FormData(e.target).get('prix_aliment_kg') });
        showToast("Prix de l'aliment enregistré.", 'success');
        afficher();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    zone.querySelector('#form-cout').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await Api.post(`/production/lots/${lot.id}/couts`, {
          categorie: fd.get('categorie'),
          libelle: fd.get('libelle'),
          montant: fd.get('montant'),
          date_cout: fd.get('date_cout'),
        });
        showToast('Coût ajouté.', 'success');
        afficher();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    zone.querySelectorAll('.btn-supprimer-cout').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await Api.del(`/production/lots/${lot.id}/couts/${btn.dataset.cout}`);
          showToast('Coût supprimé.', 'success');
          afficher();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }
  afficher();
}

// ---- Ostréiculture (V1) : synthèse d'une structure et récoltes à la douzaine ---------------------------------------------
function blocSyntheseOstreicole(s) {
  const pilules = [
    `Effectif actuel : <b>${fmt(s.effectif_actuel)}</b>`,
    s.mortalite_pct !== null ? `Mortalité cumulée : <b>${fmt(s.mortalite_pct)} %</b>` : '',
    s.recolte_nombre > 0 ? `Récolté : <b>${fmt(s.recolte_douzaines)} douzaines</b>${s.rendement_pct !== null ? ` (${fmt(s.rendement_pct)} % du départ)` : ''}` : '',
    `Mise à l'eau il y a <b>${fmt(s.jours_depuis_mise_a_l_eau)} j</b>`,
    s.taille_moyenne_cm ? `Taille : <b>${fmt(s.taille_moyenne_cm)} cm</b>` : '',
    s.salinite_ppt ? `Salinité : <b>${fmt(s.salinite_ppt)} ‰</b>` : '',
  ].filter(Boolean);
  return `<div class="pill-row">${pilules.map((p) => `<span class="pill">${p}</span>`).join('')}</div>
    <p class="desc" style="margin-top:6px">Taille commerciale indicative pour la vente fraîche : 6 à 7 cm ou plus ; 12 à 18 mois environ après la mise à l'eau (à confirmer pour votre zone).</p>`;
}

function blocRecoltesOstreicoles(lot, recoltes) {
  const ouvert = !lot.statut || lot.statut === 'EN_COURS';
  const lignes = recoltes.length
    ? recoltes
        .map(
          (r) => `<tr>
            <td>${fmtDate(r.date_recolte)}</td>
            <td class="num">${fmt(r.douzaines)}</td>
            <td class="num">${fmt(r.nombre)}</td>
            <td>${esc(DESTINATIONS_RECOLTE_LABEL[r.destination] || r.destination)}</td>
            <td>${ouvert ? `<button type="button" class="secondary btn-supprimer-recolte" data-recolte="${r.id}" title="Supprimer cette récolte">×</button>` : ''}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="empty">Aucune récolte.</td></tr>';
  return `<div id="recoltes-ostrei" style="margin-top:16px">
    <h3>Récoltes</h3>
    <table><thead><tr><th>Date</th><th>Douzaines</th><th>Nombre</th><th>Destination</th><th></th></tr></thead><tbody>${lignes}</tbody></table>
    ${
      ouvert
        ? `<form id="form-recolte" class="form-grid" autocomplete="off" style="margin-top:12px">
      <label>Date<input type="date" name="date_recolte" required value="${new Date().toISOString().slice(0, 10)}" /></label>
      ${numberStepperHTML('Douzaines récoltées', 'douzaines', { step: 1, min: 0 })}
      <label>Destination<select name="destination">${optionsListe(DESTINATIONS_RECOLTE_LABEL, 'Vente fraîche')}</select></label>
      <details><summary>Calibres (facultatif)</summary>
        ${[0, 1, 2, 3].map((i) => `<label>Calibre ${i} (nombre)<input type="number" min="0" step="1" inputmode="numeric" name="calibre_${i}" /></label>`).join('')}
      </details>
      <button type="submit">Enregistrer la récolte</button>
    </form>`
        : '<p class="desc">Cette structure est clôturée : aucune récolte ne peut y être ajoutée.</p>'
    }
  </div>`;
}

function attacherRecoltesOstreicoles(container, panel, lot) {
  const rafraichir = async () => {
    try {
      renderLotsList(container, await Api.get('/production/lots'));
    } catch (err) {
      /* les cartes se mettront à jour à la prochaine ouverture de l'écran */
    }
    openRelevePanel(container, lot, { ancre: '#recoltes-ostrei' });
  };
  const form = panel.querySelector('#form-recolte');
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const corps = { date_recolte: fd.get('date_recolte'), douzaines: fd.get('douzaines') ? Number(fd.get('douzaines')) : null, destination: fd.get('destination') || 'FRAIS' };
      [0, 1, 2, 3].forEach((i) => { if (fd.get(`calibre_${i}`)) corps[`calibre_${i}`] = Number(fd.get(`calibre_${i}`)); });
      if (isOfflineMode() || !navigator.onLine) {
        await OfflineQueue.ajouter({ method: 'POST', path: `/production/lots/${lot.id}/recoltes`, body: corps, label: `Récolte ${lot.code_lot} — ${corps.date_recolte}` });
        showToast('Hors ligne : récolte gardée sur cet appareil. Elle sera envoyée dès le retour du réseau.', 'warn');
        await updateOfflineBanner(container);
        e.target.reset();
        return;
      }
      try {
        const r = await Api.post(`/production/lots/${lot.id}/recoltes`, corps);
        showToast(r.avertissement || 'Récolte enregistrée.', r.avertissement ? 'warn' : 'success');
        await rafraichir();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
  panel.querySelectorAll('.btn-supprimer-recolte').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('Supprimer cette récolte ? Les huîtres seront remises dans la structure.')) return;
      try {
        await Api.del(`/production/lots/${lot.id}/recoltes/${btn.dataset.recolte}`);
        showToast('Récolte supprimée.', 'success');
        await rafraichir();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

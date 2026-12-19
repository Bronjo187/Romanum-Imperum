// @ts-check

import { TIME_CONFIG } from '../time/timeConfig.js';
import { ensureCuriaPolitics } from './politicsModule.js';

/**
 * 2D-Logikmodul für das römische Forschungssystem (Schritt 1, ohne UI/3D).
 *
 * Invarianten:
 * - Deterministische Integer-Ziel-Ticks (`readyAtBaseTick`).
 * - Maximal 1 laufende Forschung pro Fraktion gleichzeitig.
 * - 3 Zweige (`economy`, `army`, `navy`) mit je 4 Stufen; Stufe 1 ist gratis freigeschaltet.
 * - Vollständig kompatibel mit Alt-States ohne `faction.research`.
 */

/** @typedef {'economy' | 'army' | 'navy'} ResearchBranchId */

/** @type {ReadonlyArray<ResearchBranchId>} */
export const RESEARCH_BRANCH_IDS = Object.freeze(['economy', 'army', 'navy']);

export const RESEARCH_MIN_LEVEL = 1;
export const RESEARCH_MAX_LEVEL = 4;

const TICKS_PER_DAY = TIME_CONFIG.BASE_TICKS_PER_DAY;

/**
 * Datengetriebener Forschungskatalog (3 Zweige × 4 Stufen).
 */
export const RESEARCH_CATALOG = Object.freeze({
  economy: Object.freeze({
    id: /** @type {'economy'} */ ('economy'),
    label: 'Wirtschaft',
    levels: Object.freeze([
      Object.freeze({
        level: 1,
        name: 'Grundversorgung',
        costGold: 0,
        durationDays: 0,
        durationTicks: 0,
      }),
      Object.freeze({
        level: 2,
        name: 'Landwirtschaftsreform',
        costGold: 60,
        durationDays: 5,
        durationTicks: 5 * TICKS_PER_DAY,
      }),
      Object.freeze({
        level: 3,
        name: 'Provinzialsteuerwesen',
        costGold: 280,
        durationDays: 10,
        durationTicks: 10 * TICKS_PER_DAY,
      }),
      Object.freeze({
        level: 4,
        name: 'Annona-System',
        costGold: 900,
        durationDays: 15,
        durationTicks: 15 * TICKS_PER_DAY,
      }),
    ]),
  }),
  army: Object.freeze({
    id: /** @type {'army'} */ ('army'),
    label: 'Heer',
    levels: Object.freeze([
      Object.freeze({
        level: 1,
        name: 'Bürgeraufgebot',
        costGold: 0,
        durationDays: 0,
        durationTicks: 0,
      }),
      Object.freeze({
        level: 2,
        name: 'Kohortentaktik',
        costGold: 70,
        durationDays: 6,
        durationTicks: 6 * TICKS_PER_DAY,
      }),
      Object.freeze({
        level: 3,
        name: 'Legionsreform',
        costGold: 320,
        durationDays: 11,
        durationTicks: 11 * TICKS_PER_DAY,
      }),
      Object.freeze({
        level: 4,
        name: 'Berufsheer & Heereslogistik',
        costGold: 950,
        durationDays: 16,
        durationTicks: 16 * TICKS_PER_DAY,
      }),
    ]),
  }),
  navy: Object.freeze({
    id: /** @type {'navy'} */ ('navy'),
    label: 'Flotte',
    levels: Object.freeze([
      Object.freeze({
        level: 1,
        name: 'Küstenwache',
        costGold: 0,
        durationDays: 0,
        durationTicks: 0,
      }),
      Object.freeze({
        level: 2,
        name: 'Triremen-Flottenbau',
        costGold: 75,
        durationDays: 6,
        durationTicks: 6 * TICKS_PER_DAY,
      }),
      Object.freeze({
        level: 3,
        name: 'Corvus & Schwere Schlachtschiffe',
        costGold: 360,
        durationDays: 11,
        durationTicks: 11 * TICKS_PER_DAY,
      }),
      Object.freeze({
        level: 4,
        name: 'Serienwerften & Seeherrschaft',
        costGold: 1000,
        durationDays: 16,
        durationTicks: 16 * TICKS_PER_DAY,
      }),
    ]),
  }),
});

/**
 * Effekt-Konstanten pro Forschungsstufe (Single Source of Truth).
 */
export const RESEARCH_EFFECTS = Object.freeze({
  ECONOMY_L3_OCCUPIED_TAX_MULT: 1.25,
  ECONOMY_L4_MAX_GRAIN_BONUS: 100,
  ECONOMY_L4_PEOPLE_DAILY_DRIFT_BONUS: 0.08,
  ARMY_L2_LAND_SPEED_MULT: 1.15,
  ARMY_L3_LAND_ATTACK_MULT: 1.15,
  ARMY_L4_LAND_ATTACK_MULT: 1.3,
  ARMY_L4_GRAIN_UPKEEP_MULT: 0.75,
  NAVY_L2_PATROL_AREA_MULT: 1.2,
  NAVY_L3_HEAVY_SHIP_ATTACK_MULT: 1.25,
  NAVY_L4_PATROL_AREA_MULT: 1.35,
  NAVY_L4_SHIP_BUILD_TIME_MULT: 0.75,
  NAVY_L4_SHIP_COST_MULT: 0.8,
});

/**
 * Erzeugt einen frischen Standard-Forschungszustand (Stufe 1 überall gratis freigeschaltet).
 */
export function createDefaultResearchState() {
  return {
    levels: {
      economy: 1,
      army: 1,
      navy: 1,
    },
    active: null,
  };
}

/**
 * Normalisiert eine Forschungsstufe auf den gültigen Bereich 1..4.
 * @param {any} value
 * @returns {number}
 */
function normalizeLevel(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return RESEARCH_MIN_LEVEL;
  }
  const floored = Math.floor(value);
  if (floored < RESEARCH_MIN_LEVEL) return RESEARCH_MIN_LEVEL;
  if (floored > RESEARCH_MAX_LEVEL) return RESEARCH_MAX_LEVEL;
  return floored;
}

/**
 * Stellt sicher, dass ein Fraktions-Objekt einen gültigen `research`-Slice besitzt
 * (abwärtskompatibel für Alt-States ohne `research`).
 *
 * @param {any} factionObj
 */
export function ensureResearchState(factionObj) {
  if (!factionObj || typeof factionObj !== 'object') {
    return createDefaultResearchState();
  }
  if (!factionObj.research || typeof factionObj.research !== 'object') {
    factionObj.research = createDefaultResearchState();
    return factionObj.research;
  }
  const r = factionObj.research;
  if (!r.levels || typeof r.levels !== 'object') {
    r.levels = { economy: 1, army: 1, navy: 1 };
  } else {
    r.levels.economy = normalizeLevel(r.levels.economy);
    r.levels.army = normalizeLevel(r.levels.army);
    r.levels.navy = normalizeLevel(r.levels.navy);
  }
  if (!r.active || typeof r.active !== 'object') {
    r.active = null;
  }
  return r;
}

/**
 * Liefert die aktuelle Forschungsstufe eines Zweigs direkt aus einem Fraktions-Objekt (Zero-GC).
 * @param {any} factionObj
 * @param {ResearchBranchId} branch
 * @returns {number}
 */
export function getFactionResearchLevel(factionObj, branch) {
  const raw = factionObj?.research?.levels?.[branch];
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < RESEARCH_MIN_LEVEL
      ? RESEARCH_MIN_LEVEL
      : raw > RESEARCH_MAX_LEVEL
        ? RESEARCH_MAX_LEVEL
        : Math.floor(raw);
  }
  return RESEARCH_MIN_LEVEL;
}

/**
 * Liefert die aktuelle Forschungsstufe eines Zweigs aus dem GameState (Zero-GC).
 * @param {any} state
 * @param {ResearchBranchId} branch
 * @param {string} [factionId='rome']
 * @returns {number}
 */
export function getResearchLevel(state, branch, factionId = 'rome') {
  return getFactionResearchLevel(state?.factions?.[factionId], branch);
}

/**
 * Berechnet alle aktiven Forschungsboni direkt aus einem Fraktions-Objekt.
 * @param {any} factionObj
 */
export function getResearchBonusesFromFaction(factionObj) {
  const economy = getFactionResearchLevel(factionObj, 'economy');
  const army = getFactionResearchLevel(factionObj, 'army');
  const navy = getFactionResearchLevel(factionObj, 'navy');

  return {
    economyLevel: economy,
    armyLevel: army,
    navyLevel: navy,
    occupiedTaxMult: economy >= 3 ? RESEARCH_EFFECTS.ECONOMY_L3_OCCUPIED_TAX_MULT : 1,
    maxGrainBonus: economy >= 4 ? RESEARCH_EFFECTS.ECONOMY_L4_MAX_GRAIN_BONUS : 0,
    peopleDailyDriftBonus: economy >= 4 ? RESEARCH_EFFECTS.ECONOMY_L4_PEOPLE_DAILY_DRIFT_BONUS : 0,
    landSpeedMult: army >= 2 ? RESEARCH_EFFECTS.ARMY_L2_LAND_SPEED_MULT : 1,
    landAttackMult:
      army >= 4
        ? RESEARCH_EFFECTS.ARMY_L4_LAND_ATTACK_MULT
        : army >= 3
          ? RESEARCH_EFFECTS.ARMY_L3_LAND_ATTACK_MULT
          : 1,
    grainUpkeepMult: army >= 4 ? RESEARCH_EFFECTS.ARMY_L4_GRAIN_UPKEEP_MULT : 1,
    patrolAreaMult:
      navy >= 4
        ? RESEARCH_EFFECTS.NAVY_L4_PATROL_AREA_MULT
        : navy >= 2
          ? RESEARCH_EFFECTS.NAVY_L2_PATROL_AREA_MULT
          : 1,
    heavyShipAttackMult: navy >= 3 ? RESEARCH_EFFECTS.NAVY_L3_HEAVY_SHIP_ATTACK_MULT : 1,
    shipBuildTimeMult: navy >= 4 ? RESEARCH_EFFECTS.NAVY_L4_SHIP_BUILD_TIME_MULT : 1,
    shipCostMult: navy >= 4 ? RESEARCH_EFFECTS.NAVY_L4_SHIP_COST_MULT : 1,
  };
}

/**
 * Berechnet alle aktiven Forschungsboni einer Fraktion aus dem GameState.
 * @param {any} state
 * @param {string} [factionId='rome']
 */
export function getResearchBonuses(state, factionId = 'rome') {
  return getResearchBonusesFromFaction(state?.factions?.[factionId]);
}

/**
 * Prüft, ob eine Gebäude-Ausbaustufe durch die Forschung freigeschaltet ist.
 * Stufe 1 ist immer freigeschaltet; ab Stufe 2 wird der zugehörige Zweig geprüft.
 *
 * @param {any} state
 * @param {string} buildingId
 * @param {number} targetLevel
 * @param {string} [factionId='rome']
 */
export function checkBuildingResearchUnlock(state, buildingId, targetLevel, factionId = 'rome') {
  const safeTarget = Math.floor(Number.isFinite(targetLevel) ? targetLevel : 1);
  if (safeTarget <= 1) {
    return { ok: true };
  }

  /** @type {ResearchBranchId | null} */
  let branch = null;
  if (buildingId === 'villa_rustica' || buildingId === 'macellum' || buildingId === 'horreum') {
    branch = 'economy';
  } else if (buildingId === 'castra') {
    branch = 'army';
  }

  if (!branch) {
    return { ok: true };
  }

  const currentLevel = getResearchLevel(state, branch, factionId);
  if (currentLevel < safeTarget) {
    const branchLabel = RESEARCH_CATALOG[branch].label;
    return {
      ok: false,
      reason: `Forschung erforderlich: ${branchLabel} Stufe ${safeTarget}`,
      requiredBranch: branch,
      requiredLevel: safeTarget,
      currentLevel,
    };
  }

  return { ok: true };
}

/**
 * Prüft, ob eine Land-Einheitenklasse (`centuria`, `cohors`, `legio` / `legion`) erforscht ist.
 *
 * @param {any} state
 * @param {string} landClass
 * @param {string} [factionId='rome']
 */
export function checkLandUnitResearchUnlock(state, landClass, factionId = 'rome') {
  let requiredLevel = 1;
  let unitLabel = 'Zenturie';

  if (landClass === 'cohors') {
    requiredLevel = 2;
    unitLabel = 'Kohorte';
  } else if (landClass === 'legio' || landClass === 'legion') {
    requiredLevel = 3;
    unitLabel = 'volle Legion (4/4)';
  }

  const currentLevel = getResearchLevel(state, 'army', factionId);
  if (currentLevel < requiredLevel) {
    return {
      ok: false,
      reason: `Forschung erforderlich: Heer Stufe ${requiredLevel} für ${unitLabel}`,
      requiredBranch: /** @type {ResearchBranchId} */ ('army'),
      requiredLevel,
      currentLevel,
    };
  }

  return { ok: true };
}

/**
 * Prüft, ob eine Schiffsklasse (`transport`, `liburna`, `trireme`, `quinquereme`) erforscht ist.
 *
 * @param {any} state
 * @param {string} shipClass
 * @param {string} [factionId='rome']
 */
export function checkShipResearchUnlock(state, shipClass, factionId = 'rome') {
  let requiredLevel = 1;
  let shipLabel = 'Schiff';

  if (shipClass === 'trireme') {
    requiredLevel = 2;
    shipLabel = 'Trireme';
  } else if (shipClass === 'quinquereme') {
    requiredLevel = 3;
    shipLabel = 'Quinquereme';
  }

  const currentLevel = getResearchLevel(state, 'navy', factionId);
  if (currentLevel < requiredLevel) {
    return {
      ok: false,
      reason: `Forschung erforderlich: Flotte Stufe ${requiredLevel} für ${shipLabel}`,
      requiredBranch: /** @type {ResearchBranchId} */ ('navy'),
      requiredLevel,
      currentLevel,
    };
  }

  return { ok: true };
}

/**
 * Prüft, ob ein 4/4-Legion-Merge durch Heer Stufe 3 freigeschaltet ist.
 *
 * @param {any} state
 * @param {number} totalWeight
 * @param {string} [factionId='rome']
 */
export function checkMergeResearchUnlock(state, totalWeight, factionId = 'rome') {
  if (!Number.isFinite(totalWeight) || totalWeight < 4) {
    return { ok: true };
  }

  const currentLevel = getResearchLevel(state, 'army', factionId);
  if (currentLevel < 3) {
    return {
      ok: false,
      reason: 'Forschung erforderlich: Heer Stufe 3 für 4/4-Legion-Merge',
      requiredBranch: /** @type {ResearchBranchId} */ ('army'),
      requiredLevel: 3,
      currentLevel,
    };
  }

  return { ok: true };
}

/**
 * Startet eine neue Forschung für eine Fraktion (max. 1 laufende Forschung, Integer-Ziel-Ticks).
 *
 * @param {any} state
 * @param {object} params
 * @param {string} [params.faction='rome']
 * @param {string} params.branch
 * @param {number} [params.currentBaseTick]
 * @param {any} [params.eventBus=null]
 */
export function startResearch(
  state,
  { faction = 'rome', branch, currentBaseTick, eventBus = null }
) {
  const factionObj = state?.factions?.[faction];
  if (!factionObj) {
    return { ok: false, reason: 'Ungültige Fraktion' };
  }

  const branchSpec = RESEARCH_CATALOG[/** @type {ResearchBranchId} */ (branch)];
  if (!branchSpec) {
    return { ok: false, reason: 'Unbekannter Forschungszweig' };
  }

  const research = ensureResearchState(factionObj);
  if (research.active) {
    return {
      ok: false,
      reason: 'Es läuft bereits eine Forschung',
      activeResearch: research.active,
    };
  }

  const currentLevel = research.levels[branchSpec.id] || RESEARCH_MIN_LEVEL;
  if (currentLevel >= RESEARCH_MAX_LEVEL) {
    return {
      ok: false,
      reason: 'Maximale Forschungsstufe bereits erreicht',
      branch: branchSpec.id,
      currentLevel,
    };
  }

  const targetLevel = currentLevel + 1;
  const levelSpec = branchSpec.levels[targetLevel - 1];
  const costGold = levelSpec.costGold;
  const durationDays = levelSpec.durationDays;
  const durationTicks = levelSpec.durationTicks;

  const politics = ensureCuriaPolitics(factionObj);
  if (!politics || politics.treasury < costGold) {
    return {
      ok: false,
      reason: 'Nicht genug Gold',
      requiredGold: costGold,
      treasury: politics ? politics.treasury : 0,
    };
  }

  politics.treasury = Math.max(0, Math.round(politics.treasury - costGold));

  const nowTick =
    typeof currentBaseTick === 'number' && Number.isFinite(currentBaseTick)
      ? Math.floor(currentBaseTick)
      : typeof state?.units?.baseTicksProcessed === 'number'
        ? Math.floor(state.units.baseTicksProcessed)
        : 0;

  const order = {
    branch: branchSpec.id,
    label: branchSpec.label,
    levelName: levelSpec.name,
    targetLevel,
    costGold,
    durationDays,
    durationTicks,
    startedAtBaseTick: nowTick,
    readyAtBaseTick: nowTick + durationTicks,
  };

  research.active = order;

  if (eventBus) {
    eventBus.emit('research:started', {
      faction,
      research: order,
      treasury: politics.treasury,
    });
    eventBus.emit('politics:curiaUpdated', {
      factionId: faction,
      treasury: politics.treasury,
    });
  }

  return {
    ok: true,
    research: order,
    treasury: politics.treasury,
  };
}

/**
 * Verarbeitet fällige Forschungen deterministisch im Basis-Tick (Zero-GC bei inaktiver/wartender Forschung).
 *
 * @param {any} state
 * @param {number} currentBaseTick
 * @param {any} [eventBus=null]
 */
export function processResearchProgress(state, currentBaseTick, eventBus = null) {
  const rome = state?.factions?.rome;
  const active = rome?.research?.active;
  if (!active) return false;

  if (currentBaseTick < active.readyAtBaseTick) {
    return false;
  }

  const research = ensureResearchState(rome);
  const branch = /** @type {ResearchBranchId} */ (active.branch);
  const nextLevel = normalizeLevel(active.targetLevel);
  research.levels[branch] = nextLevel;
  research.active = null;

  // Bei Wirtschaft Stufe 4 das gecachte maxGrain direkt mitziehen (+100)
  if (branch === 'economy' && nextLevel === 4 && typeof rome.maxGrain === 'number') {
    rome.maxGrain += RESEARCH_EFFECTS.ECONOMY_L4_MAX_GRAIN_BONUS;
  }

  const branchLabel = RESEARCH_CATALOG[branch]?.label || branch;
  const toastText = `Forschung abgeschlossen: ${branchLabel} Stufe ${nextLevel}`;

  if (typeof state.pushLog === 'function') {
    state.pushLog('system', 'Forschung abgeschlossen', toastText);
  }

  if (eventBus) {
    eventBus.emit('research:completed', {
      faction: 'rome',
      branch,
      level: nextLevel,
      completedAtBaseTick: currentBaseTick,
      toastText,
    });
  }

  return true;
}

/**
 * Modul-Wrapper für die Engine-Verdrahtung (abonniert `time:baseTick`).
 */
export class ResearchModule {
  /**
   * @param {object} params
   * @param {import('../state/gameState.js').GameState} params.gameState
   * @param {import('../core/eventBus.js').EventBus} params.eventBus
   */
  constructor({ gameState, eventBus }) {
    this._gameState = gameState;
    this._eventBus = eventBus;
    this._currentBaseTick = 0;

    if (this._gameState?.factions?.rome) {
      ensureResearchState(this._gameState.factions.rome);
    }

    this._eventBus.on('time:baseTick', (payload) => {
      const tick =
        payload && typeof payload.tick === 'number'
          ? payload.tick
          : this._currentBaseTick + 1;
      this._currentBaseTick = tick;
      processResearchProgress(this._gameState, tick, this._eventBus);
    });
  }

  /**
   * @param {{ faction?: string, branch: string }} params
   */
  startResearch({ faction = 'rome', branch }) {
    return startResearch(this._gameState, {
      faction,
      branch,
      currentBaseTick: this._currentBaseTick,
      eventBus: this._eventBus,
    });
  }

  /**
   * @param {string} [factionId='rome']
   */
  getResearchState(factionId = 'rome') {
    return ensureResearchState(this._gameState?.factions?.[factionId]);
  }

  /**
   * @param {string} [factionId='rome']
   */
  getBonuses(factionId = 'rome') {
    return getResearchBonuses(this._gameState, factionId);
  }
}

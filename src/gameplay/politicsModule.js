// @ts-check

import { DILEMMAS, getDilemmaById } from '../data/dilemmas.js';
import { CRISIS_EVENTS, CAUSAL_CRISIS_EVENTS, getCrisisEventById } from '../data/crisisEvents.js';
import { SeededPRNG } from '../core/prng.js';
import { LAND_CLASSES } from '../units/unitTypes.js';
import { getResearchBonuses } from './researchModule.js';

/** Anti-Spam-Cooldown zwischen zwei politischen Dilemmata (1120 Basis-Ticks = 16 Spielwochen / 112 Tage) */
export const DILEMMA_COOLDOWN_TICKS = 1120;

/** Anti-Spam-Cooldown zwischen zwei zufälligen Naturkatastrophen-Events (2100 Basis-Ticks = 210 Spieltage, 10× seltener) */
export const CRISIS_COOLDOWN_TICKS = 2100;

/** Cooldown für kausale Unruhe-Krise (210 Basis-Ticks = 21 Spieltage) */
export const UNREST_CRISIS_COOLDOWN_TICKS = 210;

/** Langer Ruhe-Cooldown nach einem Getreidemangel-Event (1800 Basis-Ticks = 180 Spieltage) */
export const FAMINE_CRISIS_COOLDOWN_TICKS = 1800;

/** Deterministische Auslösewahrscheinlichkeit pro politischem Tick (10× seltener: 3.5 % statt 35 %) */
export const CRISIS_TRIGGER_CHANCE_PER_WEEK = 0.035;

export const VALID_POLITICAL_STANCES = Object.freeze(['optimates', 'populares', 'militarists']);

/**
 * Zentrale Konfiguration für die Curia Iulia (30 Basis-Senatoren bis max. 45 via Adlectio,
 * Klientel-Armeen, Militär-Budget, Ausrichtung, Rede, Abstimmung & Prinzipat).
 */
export const CURIA_CONFIG = Object.freeze({
  TOTAL_SEATS: 30,
  SEATS_PER_BLOCK: 10,
  MAJORITY_SEATS: 16,
  MAX_SEAT_BONUS: 15,

  // Militär-Unterhaltsbudget & Ausrichtung (Phase 2)
  DEFAULT_MILITARY_BUDGET_CAP: 12,
  BUDGET_EXCEEDED_SENATE_PENALTY: 5,
  STANCE_COOLDOWN_TICKS: 140,
  OPTIMATES_TAX_BONUS_MULT: 1.15,
  POPULARES_POLITICAL_TICK_PEOPLE_GAIN: 2,
  MILITARISTS_UPKEEP_MULT: 0.85,
  STANCE_VOTE_FOCUS_BONUS: 8,

  // Volkszufriedenheit im HOI4-Stil & Schlacht-Impulse (Phase 2C)
  VICTORY_MOMENTUM_DAILY_DRIFT: 0.15,
  VICTORY_MOMENTUM_DURATION_TICKS: 70,
  HERO_VICTORY_IMPULSE_MULT: 1.35,
  UNREST_CRISIS_PEOPLE_THRESHOLD: 25,
  FAMINE_CRISIS_GRAIN_THRESHOLD: 10,
  FAMINE_CRISIS_MIN_DAYS: 3,

  // Rede (Oratio) & Budget-Abstimmung
  SPEECH_COST: 15,
  SPEECH_COOLDOWN_TICKS: 70,
  SPEECH_DURATION_TICKS: 140,
  SPEECH_BASE_BONUS: 12,
  SPEECH_MATCHED_BONUS: 18,
  SPEECH_FACTION_BOOST: 4,
  VOTE_COOLDOWN_TICKS: 70,
  VOTE_DEFAULT_INCREMENT: 6,
  VOTE_FAIL_SENATE_PENALTY: 4,
  VOTE_CHANCE_MIN: 5,
  VOTE_CHANCE_MAX: 95,

  // Senatserweiterung (Adlectio)
  ADLECTIO_BASE_COST: 110,
  ADLECTIO_COST_STEP: 45,
  ADLECTIO_SEATS_PER_ACTION: 3,
  ADLECTIO_MAX_TOTAL_SEATS: 45,
  ADLECTIO_MAX_EXTRA_SEATS: 15,
  ADLECTIO_OPTIMATES_DELTA: -12,
  ADLECTIO_COOLDOWN_TICKS: 140,

  // Aktionskosten & Effekte
  BIND_UNIT_COST: 60,
  BIND_UNIT_OPTIMATES_DELTA: -10,
  BIND_UNIT_MILITARISTS_DELTA: 4,

  SUBVERT_SENATE_COST: 80,
  SUBVERT_SENATE_OPTIMATES_DELTA: -8,

  ABOLISH_MIN_TREASURY: 120,
  ABOLISH_MIN_MILITARISTS: 80,
  ABOLISH_OPTIMATES_TARGET: 10,

  // Unterhalt & Kampfmodifikatoren
  PERSONAL_UNIT_DAILY_UPKEEP: 3,
  SENATE_BLOCKADE_ATTACK_MULT: 0.75,
  TREASURY_EMPTY_ATTACK_MULT: 0.75,

  // Einnahmen der persönlichen Kriegskasse (Treasury)
  CARAVAN_TREASURY_REWARD: 25,
  PIRATE_DEFEAT_TREASURY: 35,
  BARBARIAN_DEFEAT_TREASURY: 50,
});

const RESOURCE_BOUNDS = Object.freeze({
  grain: Object.freeze({ min: 0, max: 200 }),
  senate: Object.freeze({ min: 0, max: 100 }),
  people: Object.freeze({ min: 0, max: 100 }),
  faction: Object.freeze({ min: 0, max: 100 }),
});

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

/**
 * @param {any} stance
 * @returns {stance is 'optimates' | 'populares' | 'militarists'}
 */
function isValidStance(stance) {
  return stance === 'optimates' || stance === 'populares' || stance === 'militarists';
}

/**
 * Liest den aktuellen Basis-Tick deterministisch aus dem GameState.
 * @param {any} state
 * @returns {number}
 */
function getCurrentBaseTick(state) {
  if (state && typeof state.getTimeSnapshot === 'function') {
    const snap = state.getTimeSnapshot();
    if (snap && snap.ticks && Number.isFinite(snap.ticks.base)) {
      return snap.ticks.base;
    }
  }
  return Number(state?.units?.baseTicksProcessed) || 0;
}

/**
 * Garantiert, dass das Politik-Objekt einer Fraktion alle Curia-Iulia- & Phase-2-Felder besitzt.
 * @param {any} faction
 */
export function ensureCuriaPolitics(faction) {
  if (!faction) return null;
  if (!faction.politics) {
    faction.politics = {
      activeDilemma: null,
      nextDilemmaAllowedAtBaseTick: 0,
      resolvedDilemmaIds: [],
      factions: { optimates: 65, populares: 65, militarists: 70 },
      treasury: 150,
      senateMode: 'republic',
      seatBonus: 0,
      militaryBudgetCap: CURIA_CONFIG.DEFAULT_MILITARY_BUDGET_CAP,
      stance: 'optimates',
      stanceCooldownUntilTick: 0,
      speechBonus: 0,
      speechTone: null,
      speechExpiresAtTick: 0,
      speechCooldownUntilTick: 0,
      voteCooldownUntilTick: 0,
      adlectioCount: 0,
      adlectioSeats: 0,
      adlectioCooldownUntilTick: 0,
      budgetExceeded: false,
      lastDailyMilitaryUpkeep: 0,
      lastDailyPenaltyUpkeep: 0,
      lastDailyBuildingGoldIncome: 0,
    };
  }
  const p = faction.politics;
  if (!p.factions) {
    p.factions = { optimates: 65, populares: 65, militarists: 70 };
  }
  if (!Number.isFinite(p.treasury)) p.treasury = 150;
  if (p.senateMode !== 'republic' && p.senateMode !== 'subverted' && p.senateMode !== 'autocracy') {
    p.senateMode = 'republic';
  }
  if (!Number.isFinite(p.seatBonus)) p.seatBonus = 0;
  if (!Number.isFinite(p.militaryBudgetCap) || p.militaryBudgetCap < 0) {
    p.militaryBudgetCap = CURIA_CONFIG.DEFAULT_MILITARY_BUDGET_CAP;
  }
  if (!isValidStance(p.stance)) p.stance = 'optimates';
  if (!Number.isFinite(p.stanceCooldownUntilTick)) p.stanceCooldownUntilTick = 0;
  if (!Number.isFinite(p.speechBonus)) p.speechBonus = 0;
  if (p.speechTone !== null && !isValidStance(p.speechTone)) p.speechTone = null;
  if (!Number.isFinite(p.speechExpiresAtTick)) p.speechExpiresAtTick = 0;
  if (!Number.isFinite(p.speechCooldownUntilTick)) p.speechCooldownUntilTick = 0;
  if (!Number.isFinite(p.voteCooldownUntilTick)) p.voteCooldownUntilTick = 0;
  if (!Number.isFinite(p.adlectioCount) || p.adlectioCount < 0) p.adlectioCount = 0;
  if (!Number.isFinite(p.adlectioSeats) || p.adlectioSeats < 0) p.adlectioSeats = 0;
  if (!Number.isFinite(p.adlectioCooldownUntilTick)) p.adlectioCooldownUntilTick = 0;
  if (typeof p.budgetExceeded !== 'boolean') p.budgetExceeded = false;
  if (!Number.isFinite(p.lastDailyMilitaryUpkeep)) p.lastDailyMilitaryUpkeep = 0;
  if (!Number.isFinite(p.lastDailyPenaltyUpkeep)) p.lastDailyPenaltyUpkeep = 0;
  if (!Number.isFinite(p.lastDailyBuildingGoldIncome)) p.lastDailyBuildingGoldIncome = 0;
  if (!Number.isFinite(p.victoryMomentumUntilTick)) p.victoryMomentumUntilTick = 0;
  if (p.activeCrisis === undefined) p.activeCrisis = null;
  if (!Number.isFinite(p.nextCrisisAllowedAtBaseTick)) p.nextCrisisAllowedAtBaseTick = 0;
  if (!Number.isFinite(p.nextUnrestCrisisAllowedAtBaseTick)) p.nextUnrestCrisisAllowedAtBaseTick = 0;
  if (!Number.isFinite(p.nextGrainCrisisAllowedAtBaseTick)) p.nextGrainCrisisAllowedAtBaseTick = 0;
  if (p.lastCrisisId === undefined) p.lastCrisisId = null;
  return p;
}

/**
 * Rundet deterministisch auf 2 Nachkommastellen (HOI4-Stil Volkszufriedenheit).
 * @param {number} value
 * @returns {number}
 */
export function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Reine Berechnungsfunktion für den täglichen Drift der Volkszufriedenheit (0–100 %, HOI4-Stil).
 * Liefert { totalDrift, breakdown } mit allen transparenten Tages-Faktoren.
 *
 * @param {any} state
 * @param {string} [factionId='rome']
 * @returns {{
 *   totalDrift: number,
 *   breakdown: {
 *     base: number,
 *     grain: number,
 *     stance: number,
 *     taxesAndOccupation: number,
 *     warWeariness: number,
 *     victoryMomentum: number
 *   }
 * }}
 */
export function computePeopleDailyDrift(state, factionId = 'rome') {
  const faction = state?.factions?.[factionId];
  const politics = ensureCuriaPolitics(faction);
  if (!faction || !politics) {
    return {
      totalDrift: 0,
      breakdown: {
        base: 0,
        grain: 0,
        stance: 0,
        taxesAndOccupation: 0,
        warWeariness: 0,
        victoryMomentum: 0,
      },
    };
  }

  // 1) Kleiner stabiler Verwaltungs-Grundwert
  const base = 0.05;

  // 2) Getreidevorrat (Max 200 -> >= 60% entspricht >= 120; < 25 knapp; 0 Hunger)
  const grainVal = Number.isFinite(faction.grain) ? faction.grain : 0;
  let grain = 0;
  if (grainVal <= 0) {
    grain = -0.45;
  } else if (grainVal < 25) {
    grain = -0.25;
  } else if (grainVal >= RESOURCE_BOUNDS.grain.max * 0.6) {
    grain = 0.15;
  }

  // 3) Politische Ausrichtung ('populares' stärkt Volkszufriedenheit kontinuierlich)
  const stance = politics.stance === 'populares' ? 0.15 : 0;

  // 4) Steuern & Besatzungs-Unruhe in besetzten Städten (bis -0.15)
  let occupationPenalty = 0;
  const cities = state?.map?.cities;
  if (cities && typeof cities === 'object') {
    const list = Array.isArray(cities) ? cities : Object.values(cities);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c || c.faction !== factionId || !c.occupied || c.razed) continue;
      if (typeof c.loyalty === 'number') {
        if (c.loyalty < 30) occupationPenalty -= 0.08;
        else if (c.loyalty < 50) occupationPenalty -= 0.04;
      }
    }
  }
  const taxesAndOccupation = round2(clamp(occupationPenalty, -0.15, 0));

  // 5) Kriegsmüdigkeit (laufende Gefechte & Verluste, bis -0.15)
  let weariness = 0;
  const units = Array.isArray(state?.units?.entities) ? state.units.entities : [];
  let inActiveCombat = false;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (u && u.alive && u.faction === factionId && u.combatState === 'fighting') {
      inActiveCombat = true;
      break;
    }
  }
  if (inActiveCombat) {
    weariness -= 0.05;
  }
  const stats = faction.stats || {};
  const lossesPenalty = Math.min(
    0.1,
    (stats.romanUnitsLost || 0) * 0.03 + (stats.caravansLost || 0) * 0.02
  );
  weariness -= lossesPenalty;
  const warWeariness = round2(clamp(weariness, -0.15, 0));

  // 6) Temporärer Sieges-Trend (victoryMomentum +0.15/Tag bis Integer-Ablauf-Tick)
  const currentTick = getCurrentBaseTick(state);
  const victoryMomentum =
    politics.victoryMomentumUntilTick > currentTick ? CURIA_CONFIG.VICTORY_MOMENTUM_DAILY_DRIFT : 0;

  // 7) Wirtschaftsforschung Stufe 4: leichter positiver Volks-Drift
  const research = getResearchBonuses(state, factionId).peopleDailyDriftBonus;

  const totalDrift = round2(
    base + grain + stance + taxesAndOccupation + warWeariness + victoryMomentum + research
  );

  return {
    totalDrift,
    breakdown: {
      base,
      grain,
      stance,
      taxesAndOccupation,
      warWeariness,
      victoryMomentum,
      research,
    },
  };
}

/**
 * Wendet bei einem gewonnenen Gefecht (Einheit besiegt oder Garnison erobert/geräumt)
 * einen kontrollierten Sofort-Bonus auf `people` (+1.0 bis +4.0, optional +35% mit unit.heroId)
 * an und setzt/verlängert `victoryMomentumUntilTick` (+70 Basis-Ticks = 7 Tage).
 *
 * @param {any} state
 * @param {object} params
 * @param {number} params.enemyMaxHp
 * @param {any} [params.victorUnit=null]
 * @param {number | null} [params.currentTick=null]
 * @param {string} [params.factionId='rome']
 */
export function applyBattleVictoryPeopleImpulse(
  state,
  { enemyMaxHp, victorUnit = null, currentTick = null, factionId = 'rome' }
) {
  const faction = state?.factions?.[factionId];
  const politics = ensureCuriaPolitics(faction);
  if (!faction || !politics) {
    return { peopleGain: 0, heroBonusApplied: false, victoryMomentumUntilTick: 0 };
  }

  const hpScale = Number.isFinite(enemyMaxHp) && enemyMaxHp > 0 ? enemyMaxHp : 80;
  const baseBonus = clamp(round2(1.0 + (hpScale / 100) * 1.5), 1.0, 4.0);
  const heroBonusApplied = Boolean(victorUnit && victorUnit.heroId);
  const peopleGain = heroBonusApplied
    ? round2(baseBonus * CURIA_CONFIG.HERO_VICTORY_IMPULSE_MULT)
    : baseBonus;

  faction.people = clamp(
    round2((Number.isFinite(faction.people) ? faction.people : 0) + peopleGain),
    RESOURCE_BOUNDS.people.min,
    RESOURCE_BOUNDS.people.max
  );

  const tick = Number.isFinite(currentTick) ? /** @type {number} */ (currentTick) : getCurrentBaseTick(state);
  const targetTick = tick + CURIA_CONFIG.VICTORY_MOMENTUM_DURATION_TICKS;
  politics.victoryMomentumUntilTick = Math.max(politics.victoryMomentumUntilTick || 0, targetTick);

  return {
    peopleGain,
    heroBonusApplied,
    victoryMomentumUntilTick: politics.victoryMomentumUntilTick,
  };
}

/**
 * Liefert den täglichen Basis-Unterhalt einer Einheit (mit Fallback für Legion & 3 Schiffsklassen).
 * @param {any} unit
 * @returns {number}
 */
export function getUnitBaseUpkeep(unit) {
  if (!unit || !unit.alive) return 0;
  if (typeof unit.upkeepPerDay === 'number' && Number.isFinite(unit.upkeepPerDay) && unit.upkeepPerDay > 0) {
    return unit.upkeepPerDay;
  }
  if (unit.type === 'legion') {
    if (unit.landClass && LAND_CLASSES[/** @type {import('../units/unitTypes.js').LandClassKey} */ (unit.landClass)]) {
      return LAND_CLASSES[/** @type {import('../units/unitTypes.js').LandClassKey} */ (unit.landClass)].upkeepPerDay;
    }
    return LAND_CLASSES.legio.upkeepPerDay;
  }
  if (unit.type === 'fleet') {
    if (unit.shipClass === 'liburna') return 1;
    if (unit.shipClass === 'quinquereme') return 4;
    return 2;
  }
  return 0;
}

/**
 * Liefert den täglichen Getreide-Unterhalt einer Einheit (aus unit.upkeepGrainPerDay oder LAND_CLASSES).
 * @param {any} unit
 * @returns {number}
 */
export function getUnitGrainUpkeep(unit) {
  if (!unit || !unit.alive) return 0;
  if (
    typeof unit.upkeepGrainPerDay === 'number' &&
    Number.isFinite(unit.upkeepGrainPerDay) &&
    unit.upkeepGrainPerDay > 0
  ) {
    return unit.upkeepGrainPerDay;
  }
  if (
    unit.domain === 'land' &&
    unit.landClass &&
    LAND_CLASSES[/** @type {import('../units/unitTypes.js').LandClassKey} */ (unit.landClass)]
  ) {
    return LAND_CLASSES[/** @type {import('../units/unitTypes.js').LandClassKey} */ (unit.landClass)]
      .upkeepGrainPerDay;
  }
  return 0;
}

/**
 * Summiert den täglichen Getreide-Unterhalt aller aktiven Einheiten einer Fraktion.
 *
 * @param {any} state
 * @param {string} [factionId='rome']
 * @param {Array<any> | null} [unitsOverride=null]
 * @returns {number}
 */
export function computeMilitaryGrainUpkeep(state, factionId = 'rome', unitsOverride = null) {
  const units = Array.isArray(unitsOverride)
    ? unitsOverride
    : Array.isArray(state?.units?.entities)
      ? state.units.entities
      : [];

  let totalGrain = 0;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (!u || !u.alive || u.faction !== factionId) continue;
    totalGrain += getUnitGrainUpkeep(u);
  }

  const grainMult = getResearchBonuses(state, factionId).grainUpkeepMult;
  return grainMult === 1 ? totalGrain : round2(totalGrain * grainMult);
}

/**
 * Summiert den täglichen Militär-Unterhalt aller aktiven Einheiten einer Fraktion
 * und wendet bei aktiver Militaristen-Ausrichtung den -15%-Rabatt (kaufmännisch gerundet, mind. 1) an.
 *
 * @param {any} state
 * @param {string} [factionId='rome']
 * @param {Array<any> | null} [unitsOverride=null]
 * @returns {number}
 */
export function computeMilitaryUpkeep(state, factionId = 'rome', unitsOverride = null) {
  const units = Array.isArray(unitsOverride)
    ? unitsOverride
    : Array.isArray(state?.units?.entities)
      ? state.units.entities
      : [];

  let rawUpkeep = 0;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (!u || !u.alive || u.faction !== factionId) continue;
    rawUpkeep += getUnitBaseUpkeep(u);
  }

  if (rawUpkeep <= 0) return 0;

  const faction = state?.factions?.[factionId];
  const stance = faction?.politics?.stance || 'optimates';
  if (stance === 'militarists') {
    return Math.max(1, Math.round(rawUpkeep * CURIA_CONFIG.MILITARISTS_UPKEEP_MULT));
  }

  return rawUpkeep;
}

/**
 * Deterministische Sitze-Berechnung der Curia Iulia (30 Basis-Sitze: 10 je Block
 * Optimaten, Populares, Militaristen inkl. seatBonus 0..15 + optionale Adlectio-Sitze 0..15 -> max. 45).
 *
 * @param {any} politics
 */
export function computeCuriaSeats(politics) {
  const f = (politics && politics.factions) || { optimates: 65, populares: 65, militarists: 70 };
  const seatBonus = clamp(Math.floor(Number(politics && politics.seatBonus) || 0), 0, CURIA_CONFIG.MAX_SEAT_BONUS);
  const adlectioSeats = clamp(
    Math.floor(Number(politics && politics.adlectioSeats) || 0),
    0,
    CURIA_CONFIG.ADLECTIO_MAX_EXTRA_SEATS
  );
  const senateMode = (politics && politics.senateMode) || 'republic';

  const blockKeys = /** @type {const} */ (['optimates', 'populares', 'militarists']);
  /** @type {Record<string, { key: string, pct: number, loyal: number, undecided: number, opposition: number, seats: Array<'loyal' | 'undecided' | 'opposition'> }>} */
  const blocks = {};

  for (let i = 0; i < blockKeys.length; i++) {
    const key = blockKeys[i];
    const pct = clamp(Math.round(Number(f[key]) || 0), 0, 100);
    const baseLoyal = clamp(Math.round(pct / 10), 0, CURIA_CONFIG.SEATS_PER_BLOCK);
    const remaining = CURIA_CONFIG.SEATS_PER_BLOCK - baseLoyal;
    const undecided =
      remaining <= 0 ? 0 : pct >= 25 && pct <= 85 ? Math.min(2, remaining) : pct >= 10 && pct < 95 ? 1 : 0;
    const opposition = CURIA_CONFIG.SEATS_PER_BLOCK - baseLoyal - undecided;

    blocks[key] = {
      key,
      pct,
      loyal: baseLoyal,
      undecided,
      opposition,
      seats: [],
    };
  }

  // Deterministische Verteilung von seatBonus (Patronage / Unterwanderung) auf nicht-loyale Sitze
  let bonusLeft = seatBonus;
  let guard = 0;
  let rrIdx = 0;
  while (bonusLeft > 0 && guard < 60) {
    guard += 1;
    const key = blockKeys[rrIdx % 3];
    rrIdx += 1;
    const blk = blocks[key];
    if (blk.loyal < CURIA_CONFIG.SEATS_PER_BLOCK) {
      blk.loyal += 1;
      if (blk.opposition > 0) {
        blk.opposition -= 1;
      } else if (blk.undecided > 0) {
        blk.undecided -= 1;
      }
      bonusLeft -= 1;
    }
  }

  let loyalSeats = 0;
  let undecidedSeats = 0;
  let oppositionSeats = 0;
  /** @type {Array<{ index: number, block: 'optimates' | 'populares' | 'militarists' | 'adlectio', status: 'loyal' | 'undecided' | 'opposition' }>} */
  const seats = [];
  let seatIndex = 0;

  for (let i = 0; i < blockKeys.length; i++) {
    const key = blockKeys[i];
    const blk = blocks[key];
    loyalSeats += blk.loyal;
    undecidedSeats += blk.undecided;
    oppositionSeats += blk.opposition;

    for (let k = 0; k < blk.loyal; k++) {
      blk.seats.push('loyal');
      seats.push({ index: seatIndex++, block: key, status: 'loyal' });
    }
    for (let k = 0; k < blk.undecided; k++) {
      blk.seats.push('undecided');
      seats.push({ index: seatIndex++, block: key, status: 'undecided' });
    }
    for (let k = 0; k < blk.opposition; k++) {
      blk.seats.push('opposition');
      seats.push({ index: seatIndex++, block: key, status: 'opposition' });
    }
  }

  // Adlectio-Sitze: direkt loyale neue Senatssitze (max. +15 -> insgesamt max. 45)
  for (let k = 0; k < adlectioSeats; k++) {
    loyalSeats += 1;
    seats.push({ index: seatIndex++, block: 'adlectio', status: 'loyal' });
  }

  const totalSeats = CURIA_CONFIG.TOTAL_SEATS + adlectioSeats;
  const majoritySeats = Math.floor(totalSeats / 2) + 1;
  const syncedSenatePercent = Math.round((loyalSeats / totalSeats) * 100);
  const hasMajority = senateMode !== 'republic' || loyalSeats >= majoritySeats;
  const isBlockaded = senateMode === 'republic' && loyalSeats < majoritySeats;

  return {
    totalSeats,
    majoritySeats,
    adlectioSeats,
    loyalSeats,
    undecidedSeats,
    oppositionSeats,
    hasMajority,
    isBlockaded,
    senateMode,
    seatBonus,
    syncedSenatePercent,
    blocks,
    seats,
  };
}

/**
 * Reine, deterministische Auswertung der Erfolgschance einer Militärbudget-Abstimmung (5..95 %).
 *
 * @param {any} state
 * @param {string} [factionId='rome']
 * @returns {{
 *   chance: number,
 *   breakdown: {
 *     senateBase: number,
 *     worldTension: number,
 *     stanceBonus: number,
 *     speechBonus: number,
 *     domesticPenalty: number
 *   }
 * }}
 */
export function computeBudgetVoteChance(state, factionId = 'rome') {
  const faction = state?.factions?.[factionId];
  const politics = ensureCuriaPolitics(faction);
  if (!faction || !politics) {
    return {
      chance: CURIA_CONFIG.VOTE_CHANCE_MIN,
      breakdown: {
        senateBase: 0,
        worldTension: 0,
        stanceBonus: 0,
        speechBonus: 0,
        domesticPenalty: 0,
      },
    };
  }

  // 1) Senats-Basis aus Anteil loyaler Senatoren (0..60 %)
  const curia = computeCuriaSeats(politics);
  const loyalRatio = curia.totalSeats > 0 ? curia.loyalSeats / curia.totalSeats : 0.5;
  const senateBase = Math.round(loyalRatio * 60);

  // 2) Weltspannung (Bedrohungslage durch Karthago, Piraten, Barbaren & feindliche Lager -> 0..25 %)
  let tension = 0;
  const units = Array.isArray(state?.units?.entities) ? state.units.entities : [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (!u || !u.alive || u.faction === factionId) continue;
    if (u.type === 'carthageArmy') tension += 6;
    else if (u.type === 'carthageFleet') tension += 5;
    else if (u.type === 'barbarian') tension += 5;
    else if (u.type === 'pirate') tension += 4;
    else tension += 3;
  }
  const cities = state?.map?.cities;
  if (cities && typeof cities === 'object') {
    const list = Array.isArray(cities) ? cities : Object.values(cities);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c || c.faction === factionId || c.razed) continue;
      tension += 2;
    }
  }
  const worldTension = clamp(tension, 0, 25);

  // 3) Rede-Bonus (nur aktiv wenn nicht abgelaufen)
  const currentTick = getCurrentBaseTick(state);
  const speechActive = politics.speechBonus > 0 && currentTick < politics.speechExpiresAtTick;
  const speechBonus = speechActive ? politics.speechBonus : 0;

  // 4) Ausrichtungs-Bonus (Stance / Passung zur Rede)
  let stanceBonus = 0;
  if (speechActive) {
    stanceBonus = politics.speechTone === politics.stance ? CURIA_CONFIG.STANCE_VOTE_FOCUS_BONUS : 0;
  } else if (
    politics.stance === 'militarists' ||
    (politics.factions && (politics.factions[politics.stance] || 0) >= 65)
  ) {
    stanceBonus = CURIA_CONFIG.STANCE_VOTE_FOCUS_BONUS;
  } else {
    stanceBonus = 4;
  }

  // 5) Innenpolitischer Malus (knappes Gold < 50, wenig Getreide < 40, Budgetüberschreitung -> bis -20 %)
  let penalty = 0;
  if (politics.treasury < 50) penalty -= 8;
  if (faction.grain < 40) penalty -= 7;
  if (computeMilitaryUpkeep(state, factionId) > politics.militaryBudgetCap) penalty -= 8;
  const domesticPenalty = clamp(penalty, -20, 0);

  const rawChance = senateBase + worldTension + stanceBonus + speechBonus + domesticPenalty;
  const chance = clamp(Math.round(rawChance), CURIA_CONFIG.VOTE_CHANCE_MIN, CURIA_CONFIG.VOTE_CHANCE_MAX);

  return {
    chance,
    breakdown: {
      senateBase,
      worldTension,
      stanceBonus,
      speechBonus,
      domesticPenalty,
    },
  };
}

/**
 * Synchronisiert state.factions['rome'].senate automatisch aus der Curia-Sitze-Berechnung.
 * @param {any} faction
 */
export function syncSenateFromCuria(faction) {
  const politics = ensureCuriaPolitics(faction);
  if (!politics) return null;
  const curia = computeCuriaSeats(politics);
  faction.senate = curia.syncedSenatePercent;
  return curia;
}

/**
 * Prüft deterministisch, ob der Senat aktuell den Nachschub für 'senate'-Armeen blockiert.
 * @param {any} faction
 * @returns {boolean}
 */
export function isSenateSupplyBlockaded(faction) {
  const politics = ensureCuriaPolitics(faction);
  if (!politics) return false;
  return computeCuriaSeats(politics).isBlockaded;
}

/**
 * Politik-, Dilemma- & Curia-Iulia-Modul (Schritt 5C + Curia Iulia).
 *
 * Verantwortlichkeiten:
 * - Hört auf den politischen Tick (alle 7 Spieltage) der Chronicle Engine.
 * - Wertet JSON-definierte Senat-vs.-Volk-Dilemmata deterministisch (ohne Zufallszahlen) aus.
 * - Verwaltet die 3 Senatsblöcke (Optimaten, Populares, Militaristen), 30 Sitze,
 *   persönliche Kriegskasse (treasury) sowie Klientel-Bindung, Senats-Unterwanderung
 *   und Prinzipats-Ausrufung strikt über CommandDispatcher.
 */
export class PoliticsModule {
  /**
   * @param {object} params
   * @param {import('../state/gameState.js').GameState} params.gameState
   * @param {import('../time/timeSystem.js').TimeSystem} params.timeSystem
   * @param {import('../core/eventBus.js').EventBus} params.eventBus
   * @param {import('../core/prng.js').SeededPRNG | null} [params.prng]
   * @param {readonly any[]} [params.dilemmas]
   * @param {readonly any[]} [params.crisisEvents]
   * @param {string} [params.factionId]
   */
  constructor({
    gameState,
    timeSystem,
    eventBus,
    prng = null,
    dilemmas = DILEMMAS,
    crisisEvents = CRISIS_EVENTS,
    factionId = 'rome',
  }) {
    this._gameState = gameState;
    this._timeSystem = timeSystem;
    this._eventBus = eventBus;
    this._prng = prng || new SeededPRNG(gameState.prngState, gameState);
    this._dilemmas = dilemmas;
    this._crisisEvents = crisisEvents;
    this._factionId = factionId;

    /** @type {symbol | null} */
    this._activeModalToken = null;
    /** @type {symbol | null} */
    this._activeCrisisModalToken = null;
    this._testCycleIndex = 0;

    this._ensurePoliticsState(factionId);
    syncSenateFromCuria(this._gameState.factions[factionId]);

    this._eventBus.on('time:politicalTick', ({ dayTick }) => {
      this.evaluatePoliticalTick(dayTick);
    });

    this._eventBus.on('time:reset', () => {
      this._resetPoliticsState(this._factionId);
    });
  }

  /**
   * @param {string} factionId
   */
  _ensurePoliticsState(factionId) {
    const faction = this._gameState.factions[factionId];
    return ensureCuriaPolitics(faction);
  }

  /**
   * @param {string} factionId
   */
  _resetPoliticsState(factionId) {
    if (this._activeModalToken !== null) {
      this._timeSystem.pauseStack.popModalPause(this._activeModalToken);
      this._activeModalToken = null;
    }
    if (this._activeCrisisModalToken !== null) {
      this._timeSystem.pauseStack.popModalPause(this._activeCrisisModalToken);
      this._activeCrisisModalToken = null;
    }
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!politics) return;
    politics.activeDilemma = null;
    politics.nextDilemmaAllowedAtBaseTick = 0;
    politics.resolvedDilemmaIds = [];
    politics.activeCrisis = null;
    politics.nextCrisisAllowedAtBaseTick = 0;
    politics.nextUnrestCrisisAllowedAtBaseTick = 0;
    politics.nextGrainCrisisAllowedAtBaseTick = 0;
    politics.victoryMomentumUntilTick = 0;
    politics.lastCrisisId = null;
    politics.stanceCooldownUntilTick = 0;
    politics.speechBonus = 0;
    politics.speechTone = null;
    politics.speechExpiresAtTick = 0;
    politics.speechCooldownUntilTick = 0;
    politics.voteCooldownUntilTick = 0;
    politics.adlectioCooldownUntilTick = 0;
    syncSenateFromCuria(faction);
    this._eventBus.emit('politics:dilemmaCleared', { factionId });
    this._eventBus.emit('politics:crisisCleared', { factionId });
    this._eventBus.emit('politics:curiaUpdated', { factionId });
  }

  /**
   * Liefert die aktuelle Sitze-Berechnung der Curia Iulia inkl. Budget-, Ausrichtungs- & Rede-Status.
   * @param {string} [factionId]
   */
  getCuriaSnapshot(factionId = this._factionId) {
    const faction = this._gameState.factions[factionId];
    const politics = ensureCuriaPolitics(faction);
    if (!politics) return null;
    const seatsInfo = computeCuriaSeats(politics);
    return {
      ...seatsInfo,
      treasury: politics.treasury,
      factions: { ...politics.factions },
      militaryBudgetCap: politics.militaryBudgetCap,
      militaryUpkeep: computeMilitaryUpkeep(this._gameState, factionId),
      stance: politics.stance,
      stanceCooldownUntilTick: politics.stanceCooldownUntilTick,
      speechBonus: politics.speechBonus,
      speechTone: politics.speechTone,
      speechExpiresAtTick: politics.speechExpiresAtTick,
      speechCooldownUntilTick: politics.speechCooldownUntilTick,
      voteCooldownUntilTick: politics.voteCooldownUntilTick,
      adlectioCount: politics.adlectioCount,
      adlectioCooldownUntilTick: politics.adlectioCooldownUntilTick,
      budgetExceeded: politics.budgetExceeded,
      lastDailyMilitaryUpkeep: politics.lastDailyMilitaryUpkeep,
      lastDailyPenaltyUpkeep: politics.lastDailyPenaltyUpkeep,
    };
  }

  /**
   * Synchronisiert faction.senate aus den aktuellen Senatssitzen und benachrichtigt die UI.
   * @param {string} [factionId]
   */
  syncCuria(factionId = this._factionId) {
    const faction = this._gameState.factions[factionId];
    if (!faction) return null;
    const curia = syncSenateFromCuria(faction);
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });
    return curia;
  }

  /**
   * Befehl: BIND_UNIT_PERSONAL — Bindet eine eigene römische Einheit für 60 Treasury
   * persönlich an den Feldherrn (Klientel-Armee), senkt Optimaten (-10), stärkt Militaristen (+4).
   * @param {string} factionId
   * @param {number} unitId
   * @param {import('../units/unitsModule.js').UnitsModule} unitsModule
   */
  bindUnitPersonal(factionId, unitId, unitsModule) {
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!faction || !politics) {
      return { ok: false, reason: 'invalid_faction' };
    }
    if (!unitsModule) {
      return { ok: false, reason: 'no_units_module' };
    }

    const unit = unitsModule.getUnitById(unitId);
    if (!unit || !unit.alive) {
      return { ok: false, reason: 'not_found' };
    }
    if (unit.faction !== factionId || (unit.type !== 'legion' && unit.type !== 'fleet')) {
      return { ok: false, reason: 'invalid_unit' };
    }
    if (unit.allegiance === 'personal') {
      return { ok: false, reason: 'already_personal' };
    }
    if (politics.treasury < CURIA_CONFIG.BIND_UNIT_COST) {
      return { ok: false, reason: 'insufficient_treasury' };
    }

    politics.treasury -= CURIA_CONFIG.BIND_UNIT_COST;
    unit.allegiance = 'personal';
    politics.factions.optimates = clamp(
      politics.factions.optimates + CURIA_CONFIG.BIND_UNIT_OPTIMATES_DELTA,
      RESOURCE_BOUNDS.faction.min,
      RESOURCE_BOUNDS.faction.max
    );
    politics.factions.militarists = clamp(
      politics.factions.militarists + CURIA_CONFIG.BIND_UNIT_MILITARISTS_DELTA,
      RESOURCE_BOUNDS.faction.min,
      RESOURCE_BOUNDS.faction.max
    );

    const curia = syncSenateFromCuria(faction);
    this._gameState.pushLog('political', 'Klientel-Armee', `${unit.name} an dich gebunden (-${CURIA_CONFIG.BIND_UNIT_COST} Gold)`);
    this._eventBus.emit('politics:unitBoundPersonal', { factionId, unitId: unit.id, unitName: unit.name, curia });
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });

    return { ok: true, unitId: unit.id, allegiance: 'personal', treasury: politics.treasury, curia };
  }

  /**
   * Befehl: SUBVERT_SENATE — Besetzt für 80 Treasury einen dauerhaften Gefolgsmann-Sitz
   * im Senat (seatBonus +1, max 15), senkt Optimaten (-8).
   * @param {string} factionId
   */
  subvertSenate(factionId) {
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!faction || !politics) {
      return { ok: false, reason: 'invalid_faction' };
    }
    if (politics.senateMode === 'autocracy') {
      return { ok: false, reason: 'already_autocracy' };
    }
    if (politics.seatBonus >= CURIA_CONFIG.MAX_SEAT_BONUS) {
      return { ok: false, reason: 'max_seat_bonus' };
    }
    if (politics.treasury < CURIA_CONFIG.SUBVERT_SENATE_COST) {
      return { ok: false, reason: 'insufficient_treasury' };
    }

    politics.treasury -= CURIA_CONFIG.SUBVERT_SENATE_COST;
    politics.seatBonus = Math.min(CURIA_CONFIG.MAX_SEAT_BONUS, politics.seatBonus + 1);
    politics.factions.optimates = clamp(
      politics.factions.optimates + CURIA_CONFIG.SUBVERT_SENATE_OPTIMATES_DELTA,
      RESOURCE_BOUNDS.faction.min,
      RESOURCE_BOUNDS.faction.max
    );

    const curia = syncSenateFromCuria(faction);
    this._gameState.pushLog(
      'political',
      'Senat unterwandert',
      `Gefolgsmann-Sitz +1 (Bonus: ${politics.seatBonus}/${CURIA_CONFIG.MAX_SEAT_BONUS})`
    );
    this._eventBus.emit('politics:senateSubverted', { factionId, seatBonus: politics.seatBonus, curia });
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });

    return { ok: true, seatBonus: politics.seatBonus, treasury: politics.treasury, curia };
  }

  /**
   * Befehl: ABOLISH_SENATE_AUTHORITY — Ruft das Prinzipat aus (senateMode = 'autocracy').
   * Voraussetzung: >= 1 Klientel-Einheit (allegiance === 'personal') UND (treasury >= 120 ODER militarists >= 80).
   * @param {string} factionId
   * @param {import('../units/unitsModule.js').UnitsModule} unitsModule
   */
  abolishSenateAuthority(factionId, unitsModule) {
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!faction || !politics) {
      return { ok: false, reason: 'invalid_faction' };
    }
    if (politics.senateMode === 'autocracy') {
      return { ok: false, reason: 'already_autocracy' };
    }

    let hasPersonalUnit = false;
    if (unitsModule) {
      const units = unitsModule.getAllUnits();
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        if (u.alive && u.faction === factionId && u.allegiance === 'personal') {
          hasPersonalUnit = true;
          break;
        }
      }
    }
    if (!hasPersonalUnit) {
      return { ok: false, reason: 'no_personal_unit' };
    }

    const meetsPowerReq =
      politics.treasury >= CURIA_CONFIG.ABOLISH_MIN_TREASURY ||
      politics.factions.militarists >= CURIA_CONFIG.ABOLISH_MIN_MILITARISTS;
    if (!meetsPowerReq) {
      return { ok: false, reason: 'requirements_not_met' };
    }

    politics.senateMode = 'autocracy';
    politics.factions.optimates = CURIA_CONFIG.ABOLISH_OPTIMATES_TARGET;
    politics.budgetExceeded = false;
    politics.lastDailyPenaltyUpkeep = 0;

    const curia = syncSenateFromCuria(faction);
    this._gameState.pushLog('political', 'Prinzipat ausgerufen!', 'Senat entmachtet — Republikanische Krise!');
    this._eventBus.emit('politics:autocracyProclaimed', { factionId, curia });
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });

    return { ok: true, senateMode: 'autocracy', curia };
  }

  /**
   * Befehl: SET_POLITICAL_STANCE — Wechselt die politische Ausrichtung (Optimaten / Populares / Militaristen).
   * Integer-Cooldown: 140 Basis-Ticks (14 Tage).
   * @param {string} factionId
   * @param {'optimates' | 'populares' | 'militarists'} stance
   */
  setPoliticalStance(factionId, stance) {
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!faction || !politics) {
      return { ok: false, reason: 'invalid_faction' };
    }
    if (!isValidStance(stance)) {
      return { ok: false, reason: 'invalid_stance' };
    }
    if (politics.stance === stance) {
      return { ok: false, reason: 'same_stance' };
    }

    const currentTick = this._timeSystem.getSnapshot().ticks.base;
    if (currentTick < politics.stanceCooldownUntilTick) {
      return {
        ok: false,
        reason: 'cooldown_active',
        cooldownUntilTick: politics.stanceCooldownUntilTick,
      };
    }

    politics.stance = stance;
    politics.stanceCooldownUntilTick = currentTick + CURIA_CONFIG.STANCE_COOLDOWN_TICKS;

    this._gameState.pushLog('political', 'Politische Ausrichtung', `Fokus gewechselt auf: ${stance}`);
    this._eventBus.emit('politics:stanceChanged', {
      factionId,
      stance,
      cooldownUntilTick: politics.stanceCooldownUntilTick,
    });
    this._eventBus.emit('politics:curiaUpdated', { factionId });

    return {
      ok: true,
      stance,
      cooldownUntilTick: politics.stanceCooldownUntilTick,
    };
  }

  /**
   * Befehl: GIVE_SENATE_SPEECH — Hält eine Senatsrede (Oratio) für 15 Gold (Cooldown 70 Ticks).
   * Gewährt +12 % Rede-Bonus (oder +18 % bei passender Ausrichtung) für 140 Ticks und stärkt die Fraktion (+4).
   * @param {string} factionId
   * @param {'optimates' | 'populares' | 'militarists'} tone
   */
  giveSenateSpeech(factionId, tone) {
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!faction || !politics) {
      return { ok: false, reason: 'invalid_faction' };
    }
    if (politics.senateMode === 'autocracy') {
      return { ok: false, reason: 'senate_abolished' };
    }
    if (!isValidStance(tone)) {
      return { ok: false, reason: 'invalid_tone' };
    }

    const currentTick = this._timeSystem.getSnapshot().ticks.base;
    if (currentTick < politics.speechCooldownUntilTick) {
      return {
        ok: false,
        reason: 'cooldown_active',
        cooldownUntilTick: politics.speechCooldownUntilTick,
      };
    }
    if (politics.treasury < CURIA_CONFIG.SPEECH_COST) {
      return { ok: false, reason: 'insufficient_treasury' };
    }

    politics.treasury -= CURIA_CONFIG.SPEECH_COST;
    const matchedStance = tone === politics.stance;
    politics.speechBonus = matchedStance ? CURIA_CONFIG.SPEECH_MATCHED_BONUS : CURIA_CONFIG.SPEECH_BASE_BONUS;
    politics.speechTone = tone;
    politics.speechExpiresAtTick = currentTick + CURIA_CONFIG.SPEECH_DURATION_TICKS;
    politics.speechCooldownUntilTick = currentTick + CURIA_CONFIG.SPEECH_COOLDOWN_TICKS;

    politics.factions[tone] = clamp(
      politics.factions[tone] + CURIA_CONFIG.SPEECH_FACTION_BOOST,
      RESOURCE_BOUNDS.faction.min,
      RESOURCE_BOUNDS.faction.max
    );

    const curia = syncSenateFromCuria(faction);
    this._gameState.pushLog(
      'political',
      'Oratio im Senat',
      `Rede (${tone}): +${politics.speechBonus}% Abstimmungsbonus (-${CURIA_CONFIG.SPEECH_COST} Gold)`
    );
    this._eventBus.emit('politics:speechGiven', {
      factionId,
      tone,
      speechBonus: politics.speechBonus,
      matchedStance,
      cooldownUntilTick: politics.speechCooldownUntilTick,
      expiresAtTick: politics.speechExpiresAtTick,
    });
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });

    return {
      ok: true,
      tone,
      speechBonus: politics.speechBonus,
      matchedStance,
      treasury: politics.treasury,
      cooldownUntilTick: politics.speechCooldownUntilTick,
      expiresAtTick: politics.speechExpiresAtTick,
      curia,
    };
  }

  /**
   * Befehl: CALL_BUDGET_VOTE — Bringt eine Militärbudget-Erhöhung im Senat zur Abstimmung.
   * Deterministischer Check über SeededPRNG (nextFloat() * 100 < chance), Cooldown 70 Ticks.
   * @param {string} factionId
   * @param {number} [increment=6]
   */
  callBudgetVote(factionId, increment = CURIA_CONFIG.VOTE_DEFAULT_INCREMENT) {
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!faction || !politics) {
      return { ok: false, reason: 'invalid_faction' };
    }
    if (politics.senateMode === 'autocracy') {
      return { ok: false, reason: 'senate_abolished' };
    }

    const currentTick = this._timeSystem.getSnapshot().ticks.base;
    if (currentTick < politics.voteCooldownUntilTick) {
      return {
        ok: false,
        reason: 'cooldown_active',
        cooldownUntilTick: politics.voteCooldownUntilTick,
      };
    }

    const resolvedIncrement =
      typeof increment === 'number' && Number.isFinite(increment) && increment > 0
        ? Math.floor(increment)
        : CURIA_CONFIG.VOTE_DEFAULT_INCREMENT;

    const { chance, breakdown } = computeBudgetVoteChance(this._gameState, factionId);
    const roll = this._prng.nextFloat() * 100;
    const passed = roll < chance;

    politics.voteCooldownUntilTick = currentTick + CURIA_CONFIG.VOTE_COOLDOWN_TICKS;
    politics.speechBonus = 0;
    politics.speechTone = null;
    politics.speechExpiresAtTick = 0;

    if (passed) {
      politics.militaryBudgetCap += resolvedIncrement;
      this._gameState.pushLog(
        'political',
        'Militärbudget erhöht',
        `Senat stimmt zu (${chance}%): Limit jetzt ${politics.militaryBudgetCap} Gold/Tag`
      );
    } else {
      const prevSenate = faction.senate;
      const pen = CURIA_CONFIG.VOTE_FAIL_SENATE_PENALTY;
      politics.factions.optimates = clamp(politics.factions.optimates - pen, 0, 100);
      politics.factions.populares = clamp(politics.factions.populares - pen, 0, 100);
      politics.factions.militarists = clamp(politics.factions.militarists - pen, 0, 100);
      syncSenateFromCuria(faction);
      faction.senate = clamp(Math.min(faction.senate, prevSenate - pen), 0, 100);
      this._gameState.pushLog(
        'political',
        'Budget-Antrag abgelehnt',
        `Senat lehnt ab (${chance}%): Senatszustimmung -${pen}`
      );
    }

    const curia = computeCuriaSeats(politics);
    this._eventBus.emit('politics:budgetVoteResolved', {
      factionId,
      passed,
      chance,
      roll,
      breakdown,
      newCap: politics.militaryBudgetCap,
      cooldownUntilTick: politics.voteCooldownUntilTick,
    });
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });

    return {
      ok: true,
      passed,
      chance,
      roll,
      breakdown,
      newCap: politics.militaryBudgetCap,
      cooldownUntilTick: politics.voteCooldownUntilTick,
    };
  }

  /**
   * Befehl: EXPAND_SENATE_ADLECTIO — Erweitert den Senat um +3 sofort loyale Sitze (max. 45 Gesamtsitze).
   * Skalierende Kosten: 110 + adlectioCount * 45 Gold, Optimaten -12, Cooldown 140 Ticks.
   * @param {string} factionId
   */
  expandSenateAdlectio(factionId) {
    const faction = this._gameState.factions[factionId];
    const politics = this._ensurePoliticsState(factionId);
    if (!faction || !politics) {
      return { ok: false, reason: 'invalid_faction' };
    }
    if (politics.senateMode === 'autocracy') {
      return { ok: false, reason: 'senate_abolished' };
    }

    const currentTotalSeats = CURIA_CONFIG.TOTAL_SEATS + politics.adlectioSeats;
    if (currentTotalSeats >= CURIA_CONFIG.ADLECTIO_MAX_TOTAL_SEATS) {
      return { ok: false, reason: 'max_senate_seats' };
    }

    const currentTick = this._timeSystem.getSnapshot().ticks.base;
    if (currentTick < politics.adlectioCooldownUntilTick) {
      return {
        ok: false,
        reason: 'cooldown_active',
        cooldownUntilTick: politics.adlectioCooldownUntilTick,
      };
    }

    const cost = CURIA_CONFIG.ADLECTIO_BASE_COST + politics.adlectioCount * CURIA_CONFIG.ADLECTIO_COST_STEP;
    if (politics.treasury < cost) {
      return { ok: false, reason: 'insufficient_treasury', cost };
    }

    const addedSeats = Math.min(
      CURIA_CONFIG.ADLECTIO_SEATS_PER_ACTION,
      CURIA_CONFIG.ADLECTIO_MAX_TOTAL_SEATS - currentTotalSeats
    );

    politics.treasury -= cost;
    politics.adlectioCount += 1;
    politics.adlectioSeats += addedSeats;
    politics.factions.optimates = clamp(
      politics.factions.optimates + CURIA_CONFIG.ADLECTIO_OPTIMATES_DELTA,
      RESOURCE_BOUNDS.faction.min,
      RESOURCE_BOUNDS.faction.max
    );
    politics.adlectioCooldownUntilTick = currentTick + CURIA_CONFIG.ADLECTIO_COOLDOWN_TICKS;

    const curia = syncSenateFromCuria(faction);
    const nextCost = CURIA_CONFIG.ADLECTIO_BASE_COST + politics.adlectioCount * CURIA_CONFIG.ADLECTIO_COST_STEP;

    this._gameState.pushLog(
      'political',
      'Adlectio im Senat',
      `+${addedSeats} loyale Sitze (${curia.totalSeats} gesamt, -${cost} Gold, Optimaten ${CURIA_CONFIG.ADLECTIO_OPTIMATES_DELTA})`
    );
    this._eventBus.emit('politics:senateExpanded', {
      factionId,
      addedSeats,
      totalSeats: curia.totalSeats,
      loyalSeats: curia.loyalSeats,
      cost,
      nextCost,
      adlectioCount: politics.adlectioCount,
      cooldownUntilTick: politics.adlectioCooldownUntilTick,
      curia,
    });
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });

    return {
      ok: true,
      addedSeats,
      totalSeats: curia.totalSeats,
      loyalSeats: curia.loyalSeats,
      cost,
      nextCost,
      adlectioCount: politics.adlectioCount,
      treasury: politics.treasury,
      cooldownUntilTick: politics.adlectioCooldownUntilTick,
      curia,
    };
  }

  /**
   * Wertet im politischen Tick (alle 7 Tage) Ausrichtungs-Boni, Budget-Überschreitung,
   * Rede-Ablauf sowie deterministische Dilemmata aus.
   * @param {number} dayCount
   * @param {string} [factionId]
   */
  evaluatePoliticalTick(dayCount, factionId = this._factionId) {
    const faction = this._gameState.factions[factionId];
    if (!faction) return null;
    const politics = this._ensurePoliticsState(factionId);
    if (!politics) return null;

    const baseTickCount = this._timeSystem.getSnapshot().ticks.base;
    let curiaChanged = false;

    // Abgelaufene Rede bereinigen
    if (politics.speechBonus > 0 && baseTickCount >= politics.speechExpiresAtTick) {
      politics.speechBonus = 0;
      politics.speechTone = null;
      politics.speechExpiresAtTick = 0;
      curiaChanged = true;
    }

    // Überschrittenes Militärbudget drückt bei aktivem Senat die Senats-Zustimmung (-5)
    if (politics.senateMode !== 'autocracy') {
      const currentUpkeep = computeMilitaryUpkeep(this._gameState, factionId);
      if (currentUpkeep > politics.militaryBudgetCap) {
        const prevSenate = faction.senate;
        const pen = CURIA_CONFIG.BUDGET_EXCEEDED_SENATE_PENALTY;
        politics.factions.optimates = clamp(politics.factions.optimates - pen, 0, 100);
        politics.factions.populares = clamp(politics.factions.populares - pen, 0, 100);
        politics.factions.militarists = clamp(politics.factions.militarists - pen, 0, 100);
        syncSenateFromCuria(faction);
        faction.senate = clamp(Math.min(faction.senate, prevSenate - pen), 0, 100);
        politics.budgetExceeded = true;
        curiaChanged = true;
      } else {
        politics.budgetExceeded = false;
      }
    } else {
      politics.budgetExceeded = false;
    }

    if (curiaChanged) {
      this._eventBus.emit('politics:curiaUpdated', { factionId });
    }

    if (politics.activeDilemma !== null || politics.activeCrisis !== null) return null;

    // Alte kontextlose Random-Dilemmata sind deaktiviert — es feuern ausschließlich kausale Krisen & Naturkatastrophen,
    // und nur wenn kein anderes Event-Modal offen ist (modalPauseCount === 0).
    const modalOpen = this._timeSystem.pauseStack.modalPauseCount > 0;
    if (modalOpen) return null;

    // 1) Schwellenwert-Krise „Unruhe im Volk“: löst ausschließlich aus, wenn people < 25
    if (
      faction.people < CURIA_CONFIG.UNREST_CRISIS_PEOPLE_THRESHOLD &&
      baseTickCount >= politics.nextUnrestCrisisAllowedAtBaseTick
    ) {
      return this._activateCrisis(factionId, CAUSAL_CRISIS_EVENTS.popular_unrest, baseTickCount);
    }

    // 2) Anhaltender Getreidemangel: löst ausschließlich aus, wenn grain <= 10 über mehrere Tage anhält
    if (
      faction.grain <= CURIA_CONFIG.FAMINE_CRISIS_GRAIN_THRESHOLD &&
      (faction.lowGrainDays || 0) >= CURIA_CONFIG.FAMINE_CRISIS_MIN_DAYS &&
      baseTickCount >= politics.nextGrainCrisisAllowedAtBaseTick
    ) {
      return this._activateCrisis(factionId, CAUSAL_CRISIS_EVENTS.sustained_famine, baseTickCount);
    }

    // 3) Historische Naturkatastrophen-Events (deterministisch via prng.js, Cooldown >= 210 Ticks)
    if (
      this._crisisEvents.length > 0 &&
      dayCount >= 7 &&
      baseTickCount >= politics.nextCrisisAllowedAtBaseTick
    ) {
      const roll = this._prng.nextFloat();
      if (roll < CRISIS_TRIGGER_CHANCE_PER_WEEK) {
        const pool =
          this._crisisEvents.length > 1 && politics.lastCrisisId
            ? this._crisisEvents.filter((ev) => ev.id !== politics.lastCrisisId)
            : this._crisisEvents;
        const idx = this._prng.nextInt(0, pool.length - 1);
        return this._activateCrisis(factionId, pool[idx], baseTickCount);
      }
    }

    return null;
  }

  /**
   * Löst ein Krisen-/Naturkatastrophen-Event deterministisch aus (z. B. für Tests oder direkte Auslösung).
   * @param {string | null} [crisisId=null]
   * @param {string} [factionId]
   */
  triggerCrisisEvent(crisisId = null, factionId = this._factionId) {
    const faction = this._gameState.factions[factionId];
    if (!faction) return null;
    const politics = this._ensurePoliticsState(factionId);
    if (!politics) return null;

    if (politics.activeCrisis !== null) {
      return this.getCrisisDefinition(politics.activeCrisis.id);
    }
    if (politics.activeDilemma !== null) {
      return null;
    }

    let chosen = crisisId ? this.getCrisisDefinition(crisisId) : null;
    if (!chosen && this._crisisEvents.length > 0) {
      const idx = this._prng.nextInt(0, this._crisisEvents.length - 1);
      chosen = this._crisisEvents[idx];
    }
    if (!chosen) return null;

    const baseTickCount = this._timeSystem.getSnapshot().ticks.base;
    return this._activateCrisis(factionId, chosen, baseTickCount);
  }

  /**
   * @param {string} factionId
   * @param {any} crisis
   * @param {number} baseTickCount
   */
  _activateCrisis(factionId, crisis, baseTickCount) {
    const politics = this._ensurePoliticsState(factionId);
    if (!politics) return null;

    const shouldAutoPause = Boolean(
      !this._gameState.config || this._gameState.config.autoPauseOnModal !== false
    );

    if (shouldAutoPause) {
      this._activeCrisisModalToken = this._timeSystem.pauseStack.pushModalPause(
        `Krise: ${crisis.title}`
      );
    } else {
      this._activeCrisisModalToken = null;
    }

    politics.activeCrisis = {
      id: crisis.id,
      triggeredAtBaseTick: baseTickCount,
      pausedByAutoModal: shouldAutoPause,
    };

    this._gameState.pushLog('political', 'Krise in der Republik', crisis.title);
    this._eventBus.emit('politics:crisisTriggered', {
      factionId,
      crisis,
      activeCrisis: politics.activeCrisis,
    });

    return crisis;
  }

  /**
   * Befehl: RESOLVE_CRISIS_STATEMENT — Löst das aktive Krisen-Event über eines der 3 öffentlichen Statements auf.
   * @param {string} factionId
   * @param {string} eventId
   * @param {number} choiceIndex
   */
  resolveCrisisStatement(factionId, eventId, choiceIndex) {
    const faction = this._gameState.factions[factionId];
    if (!faction) {
      return { ok: false, reason: 'invalid_faction' };
    }
    const politics = this._ensurePoliticsState(factionId);
    if (!politics || !politics.activeCrisis) {
      return { ok: false, reason: 'no_active_crisis' };
    }
    if (politics.activeCrisis.id !== eventId) {
      return { ok: false, reason: 'crisis_mismatch' };
    }

    const crisis = this.getCrisisDefinition(eventId);
    if (!crisis) {
      return { ok: false, reason: 'unknown_crisis' };
    }

    const idx = Math.floor(Number(choiceIndex));
    if (!Number.isFinite(idx) || idx < 0 || idx >= crisis.choices.length) {
      return { ok: false, reason: 'invalid_choice' };
    }

    const choice = crisis.choices[idx];
    const eff = choice.effects || {};

    if (Number.isFinite(eff.treasury) && eff.treasury !== 0) {
      politics.treasury = Math.max(0, Math.round(politics.treasury + eff.treasury));
    }
    if (Number.isFinite(eff.grain) && eff.grain !== 0) {
      const grainMax = Math.max(RESOURCE_BOUNDS.grain.max, faction.maxGrain || 0);
      faction.grain = clamp(faction.grain + eff.grain, RESOURCE_BOUNDS.grain.min, grainMax);
    }
    if (Number.isFinite(eff.people) && eff.people !== 0) {
      faction.people = clamp(
        round2(faction.people + eff.people),
        RESOURCE_BOUNDS.people.min,
        RESOURCE_BOUNDS.people.max
      );
    }
    if (Number.isFinite(eff.optimates) && eff.optimates !== 0) {
      politics.factions.optimates = clamp(
        politics.factions.optimates + eff.optimates,
        RESOURCE_BOUNDS.faction.min,
        RESOURCE_BOUNDS.faction.max
      );
    }
    if (Number.isFinite(eff.populares) && eff.populares !== 0) {
      politics.factions.populares = clamp(
        politics.factions.populares + eff.populares,
        RESOURCE_BOUNDS.faction.min,
        RESOURCE_BOUNDS.faction.max
      );
    }
    if (Number.isFinite(eff.militarists) && eff.militarists !== 0) {
      politics.factions.militarists = clamp(
        politics.factions.militarists + eff.militarists,
        RESOURCE_BOUNDS.faction.min,
        RESOURCE_BOUNDS.faction.max
      );
    }

    const curia = syncSenateFromCuria(faction);

    const wasAutoPaused = Boolean(politics.activeCrisis.pausedByAutoModal);
    const baseTickCount = this._timeSystem.getSnapshot().ticks.base;

    politics.activeCrisis = null;
    politics.lastCrisisId = eventId;
    if (eventId === 'popular_unrest') {
      politics.nextUnrestCrisisAllowedAtBaseTick = baseTickCount + UNREST_CRISIS_COOLDOWN_TICKS;
      politics.nextCrisisAllowedAtBaseTick = Math.max(
        politics.nextCrisisAllowedAtBaseTick || 0,
        baseTickCount + UNREST_CRISIS_COOLDOWN_TICKS
      );
    } else if (eventId === 'sustained_famine') {
      politics.nextGrainCrisisAllowedAtBaseTick = baseTickCount + FAMINE_CRISIS_COOLDOWN_TICKS;
      politics.nextCrisisAllowedAtBaseTick = Math.max(
        politics.nextCrisisAllowedAtBaseTick || 0,
        baseTickCount + UNREST_CRISIS_COOLDOWN_TICKS
      );
      faction.lowGrainDays = 0;
    } else {
      const cooldownTarget = baseTickCount + CRISIS_COOLDOWN_TICKS;
      politics.nextCrisisAllowedAtBaseTick = Math.max(politics.nextCrisisAllowedAtBaseTick || 0, cooldownTarget);
    }

    if (wasAutoPaused && this._activeCrisisModalToken !== null) {
      this._timeSystem.pauseStack.popModalPause(this._activeCrisisModalToken);
      this._activeCrisisModalToken = null;
    }

    this._gameState.pushLog('political', crisis.title, `${choice.tag}: ${choice.label}`);
    this._eventBus.emit('politics:crisisResolved', {
      factionId,
      eventId,
      choiceIndex: idx,
      crisis,
      choice,
      effects: eff,
      toastText: choice.toastText,
      cooldownUntilTick: politics.nextCrisisAllowedAtBaseTick,
    });
    this._eventBus.emit('politics:curiaUpdated', { factionId, curia });

    return {
      ok: true,
      eventId,
      choiceIndex: idx,
      stance: choice.stance,
      effects: eff,
      toastText: choice.toastText,
      cooldownUntilTick: politics.nextCrisisAllowedAtBaseTick,
      curia,
    };
  }

  /**
   * @param {string} eventId
   */
  getCrisisDefinition(eventId) {
    for (let i = 0; i < this._crisisEvents.length; i++) {
      if (this._crisisEvents[i].id === eventId) return this._crisisEvents[i];
    }
    return getCrisisEventById(eventId);
  }

  /**
   * @param {string} [factionId]
   */
  getActiveCrisis(factionId = this._factionId) {
    const faction = this._gameState.factions[factionId];
    if (!faction || !faction.politics || !faction.politics.activeCrisis) return null;
    return this.getCrisisDefinition(faction.politics.activeCrisis.id);
  }

  /**
   * Löst das nächste verfügbare Dilemma sofort aus (Dev-/Inspector-Test-Button).
   * @param {string} [factionId]
   */
  triggerTestDilemma(factionId = this._factionId) {
    const faction = this._gameState.factions[factionId];
    if (!faction) return null;
    const politics = this._ensurePoliticsState(factionId);
    if (!politics) return null;

    if (politics.activeDilemma !== null) {
      return this.getDilemmaDefinition(politics.activeDilemma.id);
    }

    let chosen = null;
    for (let i = 0; i < this._dilemmas.length; i++) {
      const d = this._dilemmas[i];
      if (!this._isResolved(politics.resolvedDilemmaIds, d.id)) {
        chosen = d;
        break;
      }
    }

    if (!chosen && this._dilemmas.length > 0) {
      chosen = this._dilemmas[this._testCycleIndex % this._dilemmas.length];
      this._testCycleIndex += 1;
    }

    if (!chosen) return null;
    const baseTickCount = this._timeSystem.getSnapshot().ticks.base;
    return this._activateDilemma(factionId, chosen, baseTickCount);
  }

  /**
   * @param {string} factionId
   * @param {any} dilemma
   * @param {number} baseTickCount
   */
  _activateDilemma(factionId, dilemma, baseTickCount) {
    const politics = this._ensurePoliticsState(factionId);
    if (!politics) return null;

    const shouldAutoPause = Boolean(
      this._gameState.config && this._gameState.config.autoPauseOnModal
    );

    if (shouldAutoPause) {
      this._activeModalToken = this._timeSystem.pauseStack.pushModalPause(
        `Dilemma: ${dilemma.title}`
      );
    } else {
      this._activeModalToken = null;
    }

    politics.activeDilemma = {
      id: dilemma.id,
      triggeredAtBaseTick: baseTickCount,
      pausedByAutoModal: shouldAutoPause,
    };

    this._gameState.pushLog('political', 'Politisches Dilemma', dilemma.title);
    this._eventBus.emit('politics:dilemmaTriggered', {
      factionId,
      dilemma,
      activeDilemma: politics.activeDilemma,
    });

    return dilemma;
  }

  /**
   * Löst das aktive Dilemma deterministisch über CommandDispatcher (RESOLVE_DILEMMA) auf.
   * Aktualisiert sowohl die klassischen Werte als auch die Curia-Iulia-Fraktionsblöcke.
   * @param {string} factionId
   * @param {string} dilemmaId
   * @param {string} choiceId
   */
  resolveDilemma(factionId, dilemmaId, choiceId) {
    const faction = this._gameState.factions[factionId];
    if (!faction) {
      return { ok: false, reason: 'invalid_faction' };
    }

    const politics = this._ensurePoliticsState(factionId);
    if (!politics || !politics.activeDilemma) {
      return { ok: false, reason: 'no_active_dilemma' };
    }

    if (politics.activeDilemma.id !== dilemmaId) {
      return { ok: false, reason: 'dilemma_mismatch' };
    }

    const dilemma = this.getDilemmaDefinition(dilemmaId);
    if (!dilemma) {
      return { ok: false, reason: 'unknown_dilemma' };
    }

    let choice = null;
    for (let i = 0; i < dilemma.choices.length; i++) {
      if (dilemma.choices[i].id === choiceId) {
        choice = dilemma.choices[i];
        break;
      }
    }
    if (!choice) {
      return { ok: false, reason: 'invalid_choice' };
    }

    const effects = choice.effects || {};
    const deltaGrain = Number.isFinite(effects.grain) ? effects.grain : 0;
    const deltaSenate = Number.isFinite(effects.senate) ? effects.senate : 0;
    const deltaPeople = Number.isFinite(effects.people) ? effects.people : 0;

    const grainMax = Math.max(RESOURCE_BOUNDS.grain.max, faction.maxGrain || 0);
    faction.grain = clamp(faction.grain + deltaGrain, RESOURCE_BOUNDS.grain.min, grainMax);
    faction.people = clamp(faction.people + deltaPeople, RESOURCE_BOUNDS.people.min, RESOURCE_BOUNDS.people.max);

    // Curia-Blöcke mitführen & Senat synchronisieren
    if (deltaSenate !== 0) {
      politics.factions.optimates = clamp(
        politics.factions.optimates + deltaSenate,
        RESOURCE_BOUNDS.faction.min,
        RESOURCE_BOUNDS.faction.max
      );
      politics.factions.militarists = clamp(
        politics.factions.militarists + Math.round(deltaSenate * 0.5),
        RESOURCE_BOUNDS.faction.min,
        RESOURCE_BOUNDS.faction.max
      );
    }
    if (deltaPeople !== 0) {
      politics.factions.populares = clamp(
        politics.factions.populares + deltaPeople,
        RESOURCE_BOUNDS.faction.min,
        RESOURCE_BOUNDS.faction.max
      );
    }

    // Abwärtskompatibel: falls keine manuelle Senats-Abweichung vorliegt, direkt aus den 30 Sitzen synchronisieren
    syncSenateFromCuria(faction);

    const wasAutoPaused = Boolean(politics.activeDilemma.pausedByAutoModal);
    const baseTickCount = this._timeSystem.getSnapshot().ticks.base;

    politics.activeDilemma = null;
    if (!this._isResolved(politics.resolvedDilemmaIds, dilemmaId)) {
      politics.resolvedDilemmaIds.push(dilemmaId);
    }
    politics.nextDilemmaAllowedAtBaseTick = baseTickCount + DILEMMA_COOLDOWN_TICKS;

    if (wasAutoPaused && this._activeModalToken !== null) {
      this._timeSystem.pauseStack.popModalPause(this._activeModalToken);
      this._activeModalToken = null;
    }

    this._gameState.pushLog('political', dilemma.title, choice.label);
    this._eventBus.emit('politics:dilemmaResolved', {
      factionId,
      dilemma,
      choice,
      effects: { grain: deltaGrain, senate: deltaSenate, people: deltaPeople },
      resultText: choice.resultText,
    });
    this._eventBus.emit('politics:curiaUpdated', { factionId });

    return {
      ok: true,
      dilemmaId,
      choiceId,
      effects: { grain: deltaGrain, senate: deltaSenate, people: deltaPeople },
      resultText: choice.resultText,
    };
  }

  /**
   * @param {string} dilemmaId
   */
  getDilemmaDefinition(dilemmaId) {
    for (let i = 0; i < this._dilemmas.length; i++) {
      if (this._dilemmas[i].id === dilemmaId) {
        return this._dilemmas[i];
      }
    }
    return getDilemmaById(dilemmaId);
  }

  /**
   * @param {string} [factionId]
   */
  getActiveDilemma(factionId = this._factionId) {
    const faction = this._gameState.factions[factionId];
    if (!faction || !faction.politics || !faction.politics.activeDilemma) {
      return null;
    }
    return this.getDilemmaDefinition(faction.politics.activeDilemma.id);
  }

  /**
   * @param {string[]} resolvedIds
   * @param {string} id
   */
  _isResolved(resolvedIds, id) {
    for (let i = 0; i < resolvedIds.length; i++) {
      if (resolvedIds[i] === id) return true;
    }
    return false;
  }

  /**
   * Deterministische Auswertung deklarativer JSON-Bedingungen.
   * @param {any} condition
   * @param {any} faction
   * @param {number} dayCount
   * @returns {boolean}
   */
  _matchesCondition(condition, faction, dayCount) {
    if (!condition || typeof condition !== 'object') return true;

    if (Array.isArray(condition.any)) {
      for (let i = 0; i < condition.any.length; i++) {
        if (this._matchesCondition(condition.any[i], faction, dayCount)) {
          return true;
        }
      }
      return false;
    }

    if (Array.isArray(condition.all)) {
      for (let i = 0; i < condition.all.length; i++) {
        if (!this._matchesCondition(condition.all[i], faction, dayCount)) {
          return false;
        }
      }
      return true;
    }

    const stats = faction.stats || {};

    if (typeof condition.grainLt === 'number' && !(faction.grain < condition.grainLt)) {
      return false;
    }
    if (
      typeof condition.caravansLostGte === 'number' &&
      !((stats.caravansLost || 0) >= condition.caravansLostGte)
    ) {
      return false;
    }
    if (typeof condition.dayCountGte === 'number' && !(dayCount >= condition.dayCountGte)) {
      return false;
    }
    if (
      typeof condition.barbariansDefeatedEq === 'number' &&
      !((stats.barbariansDefeated || 0) === condition.barbariansDefeatedEq)
    ) {
      return false;
    }
    if (typeof condition.totalVictoriesGte === 'number') {
      const victories = (stats.piratesDefeated || 0) + (stats.barbariansDefeated || 0);
      if (!(victories >= condition.totalVictoriesGte)) {
        return false;
      }
    }

    return true;
  }
}

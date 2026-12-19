// @ts-check

import { computeMilitaryGrainUpkeep, ensureCuriaPolitics } from './politicsModule.js';
import { getResearchBonuses } from './researchModule.js';

/**
 * Basiswerte für Roms Getreide-Ökonomie (identisch zu CAMPAIGN_CONFIG).
 */
export const ROME_GRAIN_ECONOMY_DEFAULTS = Object.freeze({
  BASE_PRODUCTION: 4,
  BASE_CONSUMPTION: 2,
  BASE_MAX_GRAIN: 200,
  MIN_RECRUIT_TICKS: 10,
  MAX_CASTRA_REDUCTION: 0.55,
});

/**
 * Datengetriebener Gebäude-Katalog für römische Städte & Provinzen.
 * Alle Bauzeiten sind strikt ganzzahlige Basis-Ticks (10 Basis-Ticks = 1 Spieltag).
 * `totalsByLevel` enthält die progressiven Gesamtwerte je Ausbaustufe 1..4.
 */
export const BUILDINGS_CATALOG = Object.freeze({
  villa_rustica: Object.freeze({
    id: 'villa_rustica',
    label: 'Landgüter',
    latin: 'Villa Rustica',
    maxLevel: 4,
    costs: Object.freeze([40, 110, 260, 560]),
    buildTicks: Object.freeze([40, 55, 75, 100]),
    totalsByLevel: Object.freeze([3, 8, 17, 33]),
    effectPerLevel: Object.freeze({ grainPerDay: 3 }),
  }),
  horreum: Object.freeze({
    id: 'horreum',
    label: 'Kornspeicher',
    latin: 'Horreum',
    maxLevel: 4,
    costs: Object.freeze([50, 135, 310, 660]),
    buildTicks: Object.freeze([50, 65, 85, 110]),
    totalsByLevel: Object.freeze([80, 220, 460, 860]),
    effectPerLevel: Object.freeze({ maxGrain: 80 }),
  }),
  macellum: Object.freeze({
    id: 'macellum',
    label: 'Marktplatz',
    latin: 'Macellum',
    maxLevel: 4,
    costs: Object.freeze([55, 150, 340, 720]),
    buildTicks: Object.freeze([50, 65, 85, 110]),
    totalsByLevel: Object.freeze([3, 9, 21, 45]),
    effectPerLevel: Object.freeze({ goldPerDay: 3 }),
  }),
  castra: Object.freeze({
    id: 'castra',
    label: 'Kaserne',
    latin: 'Castra',
    maxLevel: 4,
    costs: Object.freeze([65, 170, 380, 800]),
    buildTicks: Object.freeze([60, 75, 95, 120]),
    totalsByLevel: Object.freeze([0.12, 0.24, 0.38, 0.55]),
    effectPerLevel: Object.freeze({ recruitTimeReduction: 0.12 }),
  }),
});

/** @typedef {keyof typeof BUILDINGS_CATALOG} BuildingId */

const BUILDING_IDS = /** @type {ReadonlyArray<BuildingId>} */ (
  Object.freeze(/** @type {BuildingId[]} */ (Object.keys(BUILDINGS_CATALOG)))
);

/**
 * Liefert den progressiven Gesamtwert eines Gebäudes auf der angegebenen Stufe (0 = 0).
 * @param {BuildingId} buildingId
 * @param {number} level
 * @returns {number}
 */
export function getBuildingLevelTotal(buildingId, level) {
  const spec = BUILDINGS_CATALOG[buildingId];
  if (!spec || typeof level !== 'number' || !Number.isFinite(level) || level <= 0) {
    return 0;
  }
  const idx = Math.min(spec.maxLevel, Math.floor(level)) - 1;
  return spec.totalsByLevel[idx] || 0;
}

/**
 * Erzeugt ein frisches Gebäude-Stufen-Objekt für eine Stadt.
 * @returns {{ villa_rustica: number, horreum: number, macellum: number, castra: number }}
 */
export function createDefaultCityBuildings() {
  return {
    villa_rustica: 0,
    horreum: 0,
    macellum: 0,
    castra: 0,
  };
}

/**
 * Stellt sicher, dass eine Stadt ein vollständiges `buildings`-Objekt besitzt.
 * @param {any} city
 */
export function ensureCityBuildings(city) {
  if (!city || typeof city !== 'object') return createDefaultCityBuildings();
  if (!city.buildings || typeof city.buildings !== 'object') {
    city.buildings = createDefaultCityBuildings();
    return city.buildings;
  }
  for (let i = 0; i < BUILDING_IDS.length; i++) {
    const key = BUILDING_IDS[i];
    const v = city.buildings[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      city.buildings[key] = 0;
    }
  }
  return city.buildings;
}

/**
 * Stellt sicher, dass eine Fraktion eine `constructionQueue` besitzt.
 * @param {any} factionObj
 * @returns {Array<any>}
 */
export function ensureConstructionQueue(factionObj) {
  if (!factionObj || typeof factionObj !== 'object') return [];
  if (!Array.isArray(factionObj.constructionQueue)) {
    factionObj.constructionQueue = [];
  }
  return factionObj.constructionQueue;
}

/**
 * Liefert alle Städte aus `mapGrid` oder `state.map.cities` (ohne Allokation bei MapGrid._cityList).
 * @param {any} state
 * @param {any} [mapGrid=null]
 * @returns {Array<any>}
 */
function getCitiesList(state, mapGrid = null) {
  if (mapGrid && typeof mapGrid.getAllCities === 'function') {
    return mapGrid.getAllCities();
  }
  const citiesMap = state?.map?.cities;
  if (Array.isArray(citiesMap)) return citiesMap;
  if (citiesMap && typeof citiesMap === 'object') {
    return Object.values(citiesMap);
  }
  return [];
}

/**
 * Löst eine Stadt anhand ihrer ID über `mapGrid` oder `state.map.cities` auf.
 * @param {any} state
 * @param {string} cityId
 * @param {any} [mapGrid=null]
 */
export function getCityById(state, cityId, mapGrid = null) {
  if (typeof cityId !== 'string' || !cityId) return null;
  if (mapGrid && typeof mapGrid.getCity === 'function') {
    const found = mapGrid.getCity(cityId);
    if (found) return found;
  }
  const citiesMap = state?.map?.cities;
  if (citiesMap && typeof citiesMap === 'object' && !Array.isArray(citiesMap)) {
    return citiesMap[cityId] || null;
  }
  if (Array.isArray(citiesMap)) {
    for (let i = 0; i < citiesMap.length; i++) {
      if (citiesMap[i] && citiesMap[i].id === cityId) return citiesMap[i];
    }
  }
  return null;
}

/**
 * Berechnet Roms maximales Kornspeicher-Limit (Basis 200 + progressive Horreum-Boni + Forschungsbonus).
 * @param {any} state
 * @param {any} [mapGrid=null]
 * @returns {number}
 */
export function getRomeMaxGrain(state, mapGrid = null) {
  const cities = getCitiesList(state, mapGrid);
  let bonus = 0;
  for (let i = 0; i < cities.length; i++) {
    const city = cities[i];
    if (!city || city.faction !== 'rome' || city.razed === true) continue;
    const lvl = city.buildings?.horreum || 0;
    if (lvl > 0) bonus += getBuildingLevelTotal('horreum', lvl);
  }
  const researchBonus = getResearchBonuses(state, 'rome').maxGrainBonus;
  return ROME_GRAIN_ECONOMY_DEFAULTS.BASE_MAX_GRAIN + bonus + researchBonus;
}

/**
 * Zentrale Single-Source-of-Truth-Funktion für Roms tägliche Getreide-Bilanz.
 * Wird identisch im Tages-Tick UND in UI-Tooltips verwendet.
 *
 * @param {any} state
 * @param {any} [mapGrid=null]
 * @returns {{
 *   baseProduction: number,
 *   buildingProduction: number,
 *   baseConsumption: number,
 *   armyConsumption: number,
 *   cityConsumption: number,
 *   netPerDay: number,
 *   maxGrain: number
 * }}
 */
export function getRomeGrainEconomy(state, mapGrid = null) {
  const baseProduction = ROME_GRAIN_ECONOMY_DEFAULTS.BASE_PRODUCTION;
  const baseConsumption = ROME_GRAIN_ECONOMY_DEFAULTS.BASE_CONSUMPTION;

  const cities = getCitiesList(state, mapGrid);

  let buildingProduction = 0;
  let cityConsumption = 0;
  let horreumBonus = 0;

  for (let i = 0; i < cities.length; i++) {
    const city = cities[i];
    if (!city || city.faction !== 'rome' || city.razed === true) continue;

    const villaLvl = city.buildings?.villa_rustica || 0;
    if (villaLvl > 0) {
      buildingProduction += getBuildingLevelTotal('villa_rustica', villaLvl);
    }

    const horreumLvl = city.buildings?.horreum || 0;
    if (horreumLvl > 0) {
      horreumBonus += getBuildingLevelTotal('horreum', horreumLvl);
    }

    if (city.occupied === true && typeof city.upkeepGrainPerDay === 'number' && city.upkeepGrainPerDay > 0) {
      cityConsumption += city.upkeepGrainPerDay;
    }
  }

  const armyConsumption = computeMilitaryGrainUpkeep(state, 'rome');
  const researchMaxGrainBonus = getResearchBonuses(state, 'rome').maxGrainBonus;
  const maxGrain = ROME_GRAIN_ECONOMY_DEFAULTS.BASE_MAX_GRAIN + horreumBonus + researchMaxGrainBonus;
  const netPerDay = baseProduction + buildingProduction - baseConsumption - armyConsumption - cityConsumption;

  return {
    baseProduction,
    buildingProduction,
    baseConsumption,
    armyConsumption,
    cityConsumption,
    netPerDay,
    maxGrain,
  };
}

/**
 * Summiert das tägliche Gold-Einkommen aller Marktplätze (Macellum) in unzerstörten römischen Städten.
 *
 * @param {any} state
 * @param {any} [mapGrid=null]
 * @returns {number}
 */
export function getRomeBuildingGoldIncome(state, mapGrid = null) {
  const cities = getCitiesList(state, mapGrid);
  let total = 0;

  for (let i = 0; i < cities.length; i++) {
    const city = cities[i];
    if (!city || city.faction !== 'rome' || city.razed === true) continue;
    const lvl = city.buildings?.macellum || 0;
    if (lvl > 0) {
      total += getBuildingLevelTotal('macellum', lvl);
    }
  }

  return total;
}

/**
 * Berechnet die effektive Aushebungszeit (Integer-Ticks) für Land-Einheiten in einer Stadt
 * unter Berücksichtigung der dortigen Kaserne (Castra: -12/-24/-38/-55 %, mind. 10 Ticks).
 *
 * @param {any} state
 * @param {string} cityId
 * @param {number} baseBuildTicks
 * @param {any} [mapGrid=null]
 * @returns {number}
 */
export function getCityRecruitTicks(state, cityId, baseBuildTicks, mapGrid = null) {
  const safeBase =
    typeof baseBuildTicks === 'number' && Number.isFinite(baseBuildTicks)
      ? Math.max(ROME_GRAIN_ECONOMY_DEFAULTS.MIN_RECRUIT_TICKS, Math.round(baseBuildTicks))
      : ROME_GRAIN_ECONOMY_DEFAULTS.MIN_RECRUIT_TICKS;

  const city = getCityById(state, cityId, mapGrid);
  if (!city || city.faction !== 'rome' || city.razed === true) {
    return safeBase;
  }

  const castraLevel = Math.max(0, Math.min(BUILDINGS_CATALOG.castra.maxLevel, city.buildings?.castra || 0));
  if (castraLevel === 0) {
    return safeBase;
  }

  const reduction = Math.min(
    ROME_GRAIN_ECONOMY_DEFAULTS.MAX_CASTRA_REDUCTION,
    getBuildingLevelTotal('castra', castraLevel)
  );
  return Math.max(ROME_GRAIN_ECONOMY_DEFAULTS.MIN_RECRUIT_TICKS, Math.round(safeBase * (1 - reduction)));
}

/**
 * Deterministische ID-Vergabe pro Fraktions-Queue (ohne globale Zustände).
 * @param {any} factionObj
 * @returns {number}
 */
function allocateConstructionOrderId(factionObj) {
  const current =
    typeof factionObj._nextConstructionOrderId === 'number' && factionObj._nextConstructionOrderId >= 1
      ? factionObj._nextConstructionOrderId
      : 1;
  factionObj._nextConstructionOrderId = current + 1;
  return current;
}

/**
 * Validiert und reiht einen Gebäude-Ausbauauftrag (CONSTRUCT_BUILDING) sequenziell pro Stadt ein.
 *
 * @param {any} state
 * @param {object} params
 * @param {string} [params.faction='rome']
 * @param {string} [params.cityId='rome']
 * @param {string} params.buildingId
 * @param {number} [params.currentBaseTick]
 * @param {any} [params.mapGrid=null]
 * @param {any} [params.eventBus=null]
 */
export function enqueueBuildingConstruction(
  state,
  { faction = 'rome', cityId = 'rome', buildingId, currentBaseTick, mapGrid = null, eventBus = null }
) {
  const factionObj = state?.factions?.[faction];
  if (!factionObj) {
    return { ok: false, reason: 'Ungültige Fraktion' };
  }

  const spec = BUILDINGS_CATALOG[/** @type {BuildingId} */ (buildingId)];
  if (!spec) {
    return { ok: false, reason: 'Unbekanntes Gebäude' };
  }

  const city = getCityById(state, cityId, mapGrid);
  if (!city || city.faction !== faction || city.razed === true) {
    return { ok: false, reason: 'Stadt gehört nicht zur Fraktion oder ist zerstört' };
  }

  const buildings = ensureCityBuildings(city);
  const queue = ensureConstructionQueue(factionObj);

  const currentLevel = buildings[spec.id] || 0;
  let queuedSameBuildingInCity = 0;
  let lastReadyAtTickInCity = -1;

  for (let i = 0; i < queue.length; i++) {
    const existing = queue[i];
    if (existing.cityId === city.id) {
      if (existing.buildingId === spec.id) {
        queuedSameBuildingInCity += 1;
      }
      if (existing.readyAtBaseTick > lastReadyAtTickInCity) {
        lastReadyAtTickInCity = existing.readyAtBaseTick;
      }
    }
  }

  const nextLevel = currentLevel + queuedSameBuildingInCity + 1;
  if (nextLevel > spec.maxLevel) {
    return {
      ok: false,
      reason: 'Maximale Ausbaustufe erreicht',
      currentLevel,
      maxLevel: spec.maxLevel,
    };
  }

  const cost = spec.costs[nextLevel - 1];
  const buildTicks = spec.buildTicks[nextLevel - 1];
  const politics = ensureCuriaPolitics(factionObj);

  if (!politics || politics.treasury < cost) {
    return {
      ok: false,
      reason: 'Nicht genug Gold',
      requiredGold: cost,
      treasury: politics ? politics.treasury : 0,
    };
  }

  politics.treasury = Math.max(0, Math.round(politics.treasury - cost));

  const nowTick =
    typeof currentBaseTick === 'number' && Number.isFinite(currentBaseTick)
      ? Math.floor(currentBaseTick)
      : typeof state?.units?.baseTicksProcessed === 'number'
        ? Math.floor(state.units.baseTicksProcessed)
        : 0;

  const baseStartTick = lastReadyAtTickInCity >= nowTick ? lastReadyAtTickInCity : nowTick;
  const readyAtBaseTick = baseStartTick + buildTicks;

  const order = {
    id: allocateConstructionOrderId(factionObj),
    faction,
    cityId: city.id,
    cityName: city.name,
    buildingId: spec.id,
    label: spec.label,
    latin: spec.latin,
    targetLevel: nextLevel,
    cost,
    buildTicks,
    startedAtBaseTick: nowTick,
    readyAtBaseTick,
  };

  queue.push(order);

  if (eventBus) {
    eventBus.emit('buildings:queued', { faction, order, treasury: politics.treasury });
    eventBus.emit('politics:curiaUpdated', { factionId: faction, treasury: politics.treasury });
  }

  return {
    ok: true,
    order,
    treasury: politics.treasury,
  };
}

/**
 * Verarbeitet fällige Bauaufträge deterministisch im Basis-Tick (Zero-GC bei leerer/wartender Queue).
 *
 * @param {any} state
 * @param {number} currentBaseTick
 * @param {any} [mapGrid=null]
 * @param {any} [eventBus=null]
 */
export function processConstructionQueue(state, currentBaseTick, mapGrid = null, eventBus = null) {
  const rome = state?.factions?.rome;
  if (!rome || !Array.isArray(rome.constructionQueue) || rome.constructionQueue.length === 0) {
    return;
  }

  const queue = rome.constructionQueue;
  for (let i = 0; i < queue.length; ) {
    const order = queue[i];
    if (currentBaseTick < order.readyAtBaseTick) {
      i += 1;
      continue;
    }

    queue.splice(i, 1);

    const spec = BUILDINGS_CATALOG[/** @type {BuildingId} */ (order.buildingId)];
    if (!spec) continue;

    const city = getCityById(state, order.cityId, mapGrid);
    if (!city || city.faction !== order.faction || city.razed === true) {
      continue;
    }

    const buildings = ensureCityBuildings(city);
    const nextLevel = Math.min(spec.maxLevel, (buildings[spec.id] || 0) + 1);
    buildings[spec.id] = nextLevel;

    const maxGrain = getRomeMaxGrain(state, mapGrid);
    rome.maxGrain = maxGrain;

    const cityDisplayName = city.id === 'rome' ? 'Rom' : city.name;
    const toastText = `${spec.label} (Stufe ${nextLevel}) in ${cityDisplayName} fertiggestellt`;

    if (typeof state.pushLog === 'function') {
      state.pushLog('system', 'Bauwerk fertiggestellt', toastText);
    }

    if (eventBus) {
      eventBus.emit('buildings:completed', {
        faction: order.faction,
        cityId: city.id,
        cityName: city.name,
        buildingId: spec.id,
        level: nextLevel,
        maxGrain,
        order,
        toastText,
      });
    }
  }
}

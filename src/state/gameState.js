// @ts-check

import { DEFAULT_PRNG_SEED } from '../core/prng.js';

/**
 * Zentraler Spielzustand (Single Source of Truth).
 *
 * In Schritt 1 hält der GameState den synchronisierten Zeit-Snapshot,
 * Kamera-Koordinaten, ein kurzes Ereignis-Protokoll für Ticks/Pausen
 * sowie klar getrennte Platzhalter-Slices für Karte und Einheiten.
 */
export class GameState {
  /**
   * @param {object} params
   * @param {import('../time/timeSystem.js').TimeSystem} params.timeSystem
   * @param {import('../core/eventBus.js').EventBus} params.eventBus
   */
  constructor({ timeSystem, eventBus }) {
    this._timeSystem = timeSystem;
    this._eventBus = eventBus;

    this.meta = Object.freeze({
      name: 'Grand Strategy Engine',
      stage: 'Schritt 2 — Italien-Diorama (2D-Logik / 3D)',
      version: '0.2.0',
    });

    /** 3D-Kamera-Zustand (wird über realDeltaTime aktualisiert) */
    this.camera = {
      x: 0,
      y: 0,
      z: 0,
      distance: 102,
      yawDeg: 0,
      pitchDeg: 49,
      zoom: 1,
    };

    /** Karten-Slice: 2D-Logik-Metadaten, POIs, Städte, Seehäfen, Render-Stats & Hover-Zelle */
    this.map = {
      initialized: true,
      mode: 'step6-italy-carthage-diorama-3d',
      summary: null,
      pois: null,
      cities: null,
      ports: null,
      renderStats: { drawCalls: 0, triangles: 0 },
      hoveredCell: null,
      provinces: [],
    };

    /** Engine- & Multiplayer-Konfiguration */
    this.config = {
      autoPauseOnModal: true,
    };

    /** Entwickler-Flags (nicht-destruktive Render-Overrides) */
    this.dev = {
      fogDisabled: false,
    };

    /** Deterministischer Integer-Zustand für Mulberry32-PRNG */
    this.prngState = DEFAULT_PRNG_SEED;

    /** Einmalige Pop-up-ID für neu freigeschaltete Kriegshelden (Schritt 2 UI) */
    /** @type {string | null} */
    this.pendingHeroUnlockId = null;

    /**
     * Fraktions-Struktur (Multiplayer- & Kampagnen-Grundlage):
     * Kriegsnebel, Städte/Häfen sowie Ressourcen- und Statistikwerte liegen strikt pro Fraktion.
     */
    this.factions = {
      rome: {
        id: 'rome',
        name: 'Rom',
        fogOfWar: null,
        cities: ['rome', 'syracuse'],
        ports: ['portusOstiae', 'portusSyracusae'],
        transports: {
          total: 0,
          inUse: 0,
        },
        recruitmentQueue: [],
        shipyardQueue: [],
        barracksQueue: [],
        constructionQueue: [],
        research: {
          levels: {
            economy: 1,
            army: 1,
            navy: 1,
          },
          active: null,
        },
        heroes: {},
        grain: 100,
        maxGrain: 200,
        senate: 70,
        people: 65,
        peopleDailyDrift: 0,
        peopleDriftBreakdown: {
          base: 0.05,
          grain: 0,
          stance: 0,
          taxesAndOccupation: 0,
          warWeariness: 0,
          victoryMomentum: 0,
          research: 0,
        },
        lowGrainDays: 0,
        stats: {
          caravansDelivered: 0,
          caravansLost: 0,
          piratesDefeated: 0,
          barbariansDefeated: 0,
          carthageUnitsDefeated: 0,
          romanUnitsLost: 0,
          citiesOccupied: 0,
          citiesRazed: 0,
          campsCleared: 0,
          citiesLost: 0,
        },
        politics: {
          activeDilemma: null,
          nextDilemmaAllowedAtBaseTick: 0,
          resolvedDilemmaIds: [],
          factions: {
            optimates: 65,
            populares: 65,
            militarists: 70,
          },
          treasury: 150,
          senateMode: 'republic',
          seatBonus: 0,
          militaryBudgetCap: 12,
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
          victoryMomentumUntilTick: 0,
          activeCrisis: null,
          nextCrisisAllowedAtBaseTick: 0,
          nextUnrestCrisisAllowedAtBaseTick: 0,
          nextGrainCrisisAllowedAtBaseTick: 0,
          lastCrisisId: null,
        },
      },
      carthage: {
        id: 'carthage',
        name: 'Karthago',
        fogOfWar: null,
        cities: ['carthage', 'utica', 'capBonCamp', 'numidianCamp'],
        ports: ['kothon', 'uticaPort'],
        transports: {
          total: 2,
          inUse: 0,
        },
        recruitmentQueue: [],
        stats: {
          unitsLost: 0,
          shipsLost: 0,
        },
      },
    };

    /** Einheiten-Slice (arbeitet rein auf gameDeltaTime & Ticks; Auswahl-ID für UI/Renderer) */
    this.units = {
      initialized: true,
      entities: [],
      selectedUnitId: null,
      /** @type {number[]} */
      selectedUnitIds: [],
      accumulatedSimTime: 0,
      lastSimDelta: 0,
      baseTicksProcessed: 0,
      dayTicksProcessed: 0,
      politicalTicksProcessed: 0,
    };

    /** @type {Array<{ id: number, type: 'political' | 'day' | 'pause' | 'speed' | 'system', label: string, detail: string }>} */
    this.eventLog = [];
    this._nextLogId = 1;
    this._maxLogEntries = 10;

    this._bindTimeEvents();
  }

  _bindTimeEvents() {
    this._eventBus.on('time:pauseChanged', (pause) => {
      const detail = pause.isPaused
        ? pause.pauseSource === 'BOTH'
          ? `Manuell + Modal (${pause.modalPauseCount})`
          : pause.pauseSource === 'MODAL'
            ? `Modal-Stack (${pause.modalPauseCount})`
            : 'Manuell (Leertaste)'
        : 'Simulation läuft';
      this.pushLog('pause', pause.isPaused ? 'Pausiert' : 'Fortgesetzt', detail);
    });

    this._eventBus.on('time:speedChanged', (preset) => {
      this.pushLog('speed', `Tempo ${preset.shortLabel}`, `Stufe ${preset.level} (${preset.label})`);
    });

    this._eventBus.on('time:dayTick', ({ dayTick, date }) => {
      this.pushLog('day', `Tages-Tick #${dayTick}`, date.formatted);
    });

    this._eventBus.on('time:politicalTick', ({ politicalTick, date }) => {
      this.pushLog('political', `Politischer Tick #${politicalTick}`, `${date.formatted} (Woche ${date.week})`);
    });

    this._eventBus.on('time:reset', () => {
      this.units.accumulatedSimTime = 0;
      this.units.lastSimDelta = 0;
      this.units.baseTicksProcessed = 0;
      this.units.dayTicksProcessed = 0;
      this.units.politicalTicksProcessed = 0;
      this.eventLog = [];
      this.pushLog('system', 'Uhr zurückgesetzt', 'Tag 1, Jahr 1');
    });
  }

  /**
   * Fügt einen Eintrag ins kompakte Engine-Protokoll ein.
   * @param {'political' | 'day' | 'pause' | 'speed' | 'system'} type
   * @param {string} label
   * @param {string} detail
   */
  pushLog(type, label, detail) {
    this.eventLog.unshift({
      id: this._nextLogId++,
      type,
      label,
      detail,
    });
    if (this.eventLog.length > this._maxLogEntries) {
      this.eventLog.length = this._maxLogEntries;
    }
  }

  /**
   * Liefert den aktuellen Zeit-Snapshot.
   */
  getTimeSnapshot() {
    return this._timeSystem.getSnapshot();
  }
}

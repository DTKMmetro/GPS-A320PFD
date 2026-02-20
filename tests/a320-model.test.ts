import { describe, expect, it } from 'vitest';
import {
  A320_APPROACH_SPEED_KT,
  A320_CL_LOW_SPEED,
  A320_CRUISE_SPEED_KT,
  A320_DEFAULT_GROSS_MASS_KG,
  A320_FLAP_CONFIGS,
  A320_FLAP_MINIMUM_SPEEDS_KT,
  A320_FLAP_OPTIMUM_SPEEDS_KT,
  A320_FLAP_TABLE,
  A320_G0,
  A320_INITIAL_CLIMB_SPEED_KT,
  A320_NOMINAL_VLS_KT,
  A320_PATTERN_SPEED_KT,
  A320_RHO0,
  A320_VAPP_KT,
  A320_VFE_1_PLUS_F_KT,
  A320_VFE_MAX_KT,
  A320_VFE_NEXT_KT,
  A320_VLS_KT,
  A320_VLS_VFE_MARGIN_KT,
  A320_VMCLANDING_KT,
  A320_VMAX_KT,
  A320_VMO_KT,
  A320_WING_AREA_M2,
  FLAP_DWELL_S,
  FLAP_EXTENSION_SPEEDS_KT,
  FLAP_EXTENSION_SPEEDS_MODEL_KT,
  FLAP_HYSTERESIS_KT,
  KT_PER_MPS,
  computeNominalVlsKt,
  ktToMps,
  mpsToKt,
  vfeNextKt,
  vmaxKt,
  type FlapConfig,
} from '../src/a320';

const TENTHS = (values: readonly number[]): number[] =>
  values.map((value) => Math.round(value * 10) / 10);

describe('A320 derived model data', () => {
  it('uses the documented m/s→kt factor and reference speed conversions', () => {
    expect(KT_PER_MPS).toBeCloseTo(1.943844, 6);
    expect(mpsToKt(69.45)).toBeCloseTo(135.0, 2); // copilot ApproachSpeed 69.45 m/s
    expect(Math.round(mpsToKt(69.45) * 10) / 10).toBe(135.0);
    expect(Math.round(mpsToKt(180.1) * 10) / 10).toBe(350.1); // a320 MaximumAirspeed
    expect(Math.round(mpsToKt(154.3) * 10) / 10).toBe(299.9); // CruiseAirspeed
    expect(ktToMps(mpsToKt(123.4))).toBeCloseTo(123.4, 10);
    expect(mpsToKt(0)).toBe(0);
  });

  it('holds FlapInfo-derived VFE limits and the exact next-configuration VFE marker table', () => {
    // raw FlapInfo MaximumSpeed values (m/s) -> kt, one decimal
    const rawMps = [180.0, 118.3, 102.9, 95.2, 91.1];
    expect(TENTHS(rawMps.map(mpsToKt))).toEqual([349.9, 230.0, 200.0, 185.1, 177.1]);
    expect([...A320_VFE_MAX_KT]).toEqual([349.9, 230, 200, 185.1, 177.1]);

    // LEAD: VFE marker = VFE of the NEXT configuration; config 4 has none.
    expect([...A320_VFE_NEXT_KT.slice(0, 4)]).toEqual([230, 200, 185.1, 177.1]);
    expect(Number.isNaN(A320_VFE_NEXT_KT[4])).toBe(true);
    expect(vfeNextKt(0)).toBe(230);
    expect(vfeNextKt(1)).toBe(200);
    expect(vfeNextKt(2)).toBe(185.1);
    expect(vfeNextKt(3)).toBe(177.1);
    expect(vfeNextKt(4)).toBeNull();
    expect(vfeNextKt(5 as FlapConfig)).toBeNull();
    expect(vfeNextKt(-1 as FlapConfig)).toBeNull();
    expect(A320_VFE_1_PLUS_F_KT).toBe(215);
  });

  it('uses VMO 350.1 kt as VMAX and the documented VAPP/reference speeds', () => {
    expect(A320_VMO_KT).toBe(350.1);
    expect(A320_VMAX_KT).toBe(350.1);
    expect(A320_VMAX_KT).toBe(A320_VMO_KT);
    // The PFD overspeed boundary is min(VMO, current flap VFE): clean uses
    // VMO 350.1 kt, then each flap configuration lowers VMAX to its VFE.
    expect([0, 1, 2, 3, 4].map((config) => vmaxKt(config))).toEqual([
      350.1, 230, 200, 185.1, 177.1,
    ]);
    expect(vmaxKt(9)).toBe(350.1);
    expect(A320_VAPP_KT).toBe(135.0);
    expect(A320_APPROACH_SPEED_KT).toBe(A320_VAPP_KT);
    expect(A320_INITIAL_CLIMB_SPEED_KT).toBe(150.0);
    expect(A320_PATTERN_SPEED_KT).toBe(180.0);
    expect(A320_CRUISE_SPEED_KT).toBe(299.9);
  });

  it('derives nominal 60 t / ISA VLS from the lift equation, not FlapInfo MinimumSpeed', () => {
    expect(A320_DEFAULT_GROSS_MASS_KG).toBe(60000);
    expect(A320_G0).toBeCloseTo(9.80665, 10);
    expect(A320_RHO0).toBe(1.225);
    expect(A320_WING_AREA_M2).toBe(124);
    expect(A320_VMCLANDING_KT).toBe(113);
    expect(A320_VLS_VFE_MARGIN_KT).toBe(5);
    expect([...A320_CL_LOW_SPEED]).toEqual([0.85, 1.43, 1.5, 1.65, 1.74]);

    const expectedRaw = A320_CL_LOW_SPEED.map(
      (cl) =>
        mpsToKt(
          Math.sqrt(
            (2 * A320_DEFAULT_GROSS_MASS_KG * A320_G0) /
              (A320_RHO0 * A320_WING_AREA_M2 * cl),
          ),
        ),
    );
    const expectedRounded = [185.6, 143.1, 139.7, 133.2, 129.7];
    expect(TENTHS(expectedRaw)).toEqual(expectedRounded);

    for (const config of A320_FLAP_CONFIGS) {
      const value = computeNominalVlsKt(config);
      expect(value).toBeCloseTo(expectedRaw[config], 9);
      expect(value).toBeGreaterThanOrEqual(A320_VMCLANDING_KT);
      if (config < 4) {
        expect(value).toBeLessThanOrEqual(A320_VFE_NEXT_KT[config] - A320_VLS_VFE_MARGIN_KT);
      }
    }
    expect(computeNominalVlsKt(5 as FlapConfig)).toBeNaN();
    expect(computeNominalVlsKt(-1 as FlapConfig)).toBeNaN();

    // Public marker values are the one-decimal results.
    expect([...A320_VLS_KT]).toEqual(expectedRounded);
    expect([...A320_NOMINAL_VLS_KT]).toEqual(expectedRounded);
    expect(A320_VLS_KT[0]).toBeCloseTo(185.6, 1);
    expect(A320_VLS_KT[1]).toBeCloseTo(143.1, 1);
    expect(A320_VLS_KT[2]).toBeCloseTo(139.7, 1);
    expect(A320_VLS_KT[3]).toBeCloseTo(133.2, 1);
    expect(A320_VLS_KT[4]).toBeCloseTo(129.7, 1);

    // It is deliberately NOT the raw FlapInfo MinimumSpeed table.
    expect([...A320_FLAP_MINIMUM_SPEEDS_KT]).toEqual([166.6, 130.0, 129.8, 127.9, 110.0]);
    expect(A320_VLS_KT[0]).not.toBeCloseTo(A320_FLAP_MINIMUM_SPEEDS_KT[0], 1);
    expect(A320_VLS_KT[4]).not.toBeCloseTo(A320_FLAP_MINIMUM_SPEEDS_KT[4], 1);
  });

  it('keeps the compatibility flap table consistent with nominal VLS, OptimumSpeed and VFE max', () => {
    expect(A320_FLAP_TABLE).toHaveLength(5);
    expect(A320_FLAP_TABLE.map((row) => row.config)).toEqual([0, 1, 2, 3, 4]);
    expect(A320_FLAP_TABLE.map((row) => row.minKt)).toEqual([...A320_VLS_KT]);
    expect(A320_FLAP_TABLE.map((row) => row.optKt)).toEqual([...A320_FLAP_OPTIMUM_SPEEDS_KT]);
    expect(A320_FLAP_TABLE.map((row) => row.maxKt)).toEqual([...A320_VFE_MAX_KT]);
    expect([...A320_FLAP_OPTIMUM_SPEEDS_KT]).toEqual([209.9, 199.8, 179.8, 150.0, 140.0]);
    expect(A320_FLAP_TABLE[0]).toEqual({ config: 0, minKt: 185.6, optKt: 209.9, maxKt: 349.9 });
    expect(A320_FLAP_TABLE[4]).toEqual({ config: 4, minKt: 129.7, optKt: 140.0, maxKt: 177.1 });
    // The OptimumSpeed table is only a backup/alternative, never the default schedule.
    expect(A320_FLAP_OPTIMUM_SPEEDS_KT).not.toEqual(FLAP_EXTENSION_SPEEDS_KT);
  });

  it('keeps the user flap schedule 200/180/160/150, 6 kt hysteresis and 1 s dwell as defaults', () => {
    expect([...FLAP_EXTENSION_SPEEDS_KT]).toEqual([200, 180, 160, 150]);
    expect([...FLAP_EXTENSION_SPEEDS_MODEL_KT]).toEqual([200, 180, 150, 140]);
    expect(FLAP_HYSTERESIS_KT).toBe(6);
    expect(FLAP_DWELL_S).toBe(1);
    expect(A320_FLAP_OPTIMUM_SPEEDS_KT[0]).toBeCloseTo(209.9, 1);
    expect(A320_FLAP_OPTIMUM_SPEEDS_KT[4]).toBeCloseTo(140.0, 1);
  });
});

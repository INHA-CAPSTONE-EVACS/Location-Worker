import type {EdgeCellTable, GeoPoint} from './edge-cell-table';

export interface ActiveVehicleSample {
  readonly latitude: number;
  readonly longitude: number;
  readonly headingDegrees: number;
  readonly h3CellId: string;
}

const EARTH_RADIUS_M = 6_371_008.8;
const MAX_MATCH_DISTANCE_M = 35;
const MAX_HEADING_DIFF_DEG = 60;

const radians = (deg: number) => (deg * Math.PI) / 180;
const degrees = (rad: number) => (rad * 180) / Math.PI;
const normalizeHeading = (h: number) => ((h % 360) + 360) % 360;
const signedAngle = (from: number, to: number) =>
  (((to - from + 540) % 360) + 360) % 360 - 180;
const headingDifference = (a: number, b: number) => Math.abs(signedAngle(a, b));

function bearingDegrees(a: GeoPoint, b: GeoPoint): number {
  const latA = radians(a.latitude);
  const latB = radians(b.latitude);
  const lon = radians(signedAngle(a.longitude, b.longitude));
  return normalizeHeading(
    degrees(
      Math.atan2(
        Math.sin(lon) * Math.cos(latB),
        Math.cos(latA) * Math.sin(latB) -
          Math.sin(latA) * Math.cos(latB) * Math.cos(lon),
      ),
    ),
  );
}

function projectOnPolyline(
  point: GeoPoint,
  geometry: readonly GeoPoint[],
): {distanceM: number; headingDegrees: number} {
  let nearest = Infinity;
  let heading = 0;
  const scale = Math.cos(radians(point.latitude));
  for (let i = 1; i < geometry.length; i++) {
    const start = geometry[i - 1]!;
    const end = geometry[i]!;
    const ax =
      radians(signedAngle(point.longitude, start.longitude)) *
      EARTH_RADIUS_M *
      scale;
    const ay = radians(start.latitude - point.latitude) * EARTH_RADIUS_M;
    const bx =
      radians(signedAngle(point.longitude, end.longitude)) *
      EARTH_RADIUS_M *
      scale;
    const by = radians(end.latitude - point.latitude) * EARTH_RADIUS_M;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    const dist = Math.hypot(ax + t * dx, ay + t * dy);
    if (dist < nearest) {
      nearest = dist;
      heading = bearingDegrees(start, end);
    }
  }
  return {distanceM: nearest, headingDegrees: heading};
}

export function tableHasGeometry(table: EdgeCellTable): boolean {
  for (const edge of table.edges.values()) {
    if (edge.geometry && edge.geometry.length >= 2) return true;
  }
  return false;
}

/**
 * 차량의 좌표·진행각을 엣지 폴리라인에 직접 매칭해 방향별 ρ_e [대/km/차로]를 계산한다.
 * 같은 H3 셀을 지나는 반대 방향·우회 엣지가 혼잡에 오염되지 않도록 한다.
 */
export function computeEdgeDensitiesFromVehicles(
  vehicles: readonly ActiveVehicleSample[],
  table: EdgeCellTable,
): Map<string, number> {
  const cellToEdges = new Map<string, string[]>();
  const allGeoEdgeIds: string[] = [];
  for (const [edgeId, edge] of table.edges) {
    if (!edge.geometry || edge.geometry.length < 2) continue;
    allGeoEdgeIds.push(edgeId);
    for (const cellId of edge.cells.keys()) {
      let list = cellToEdges.get(cellId);
      if (!list) {
        list = [];
        cellToEdges.set(cellId, list);
      }
      list.push(edgeId);
    }
  }

  const counts = new Map<string, number>();
  const matchFrom = (
    vehicle: ActiveVehicleSample,
    candidates: readonly string[],
  ): string | null => {
    let bestId: string | null = null;
    let bestScore = Infinity;
    for (const edgeId of candidates) {
      const edge = table.edges.get(edgeId);
      if (!edge?.geometry || edge.geometry.length < 2) continue;
      const proj = projectOnPolyline(vehicle, edge.geometry);
      if (proj.distanceM > MAX_MATCH_DISTANCE_M) continue;
      const diff = headingDifference(vehicle.headingDegrees, proj.headingDegrees);
      if (diff > MAX_HEADING_DIFF_DEG) continue;
      const score = proj.distanceM + diff * 0.25;
      if (score < bestScore) {
        bestScore = score;
        bestId = edgeId;
      }
    }
    return bestId;
  };

  for (const vehicle of vehicles) {
    const localCandidates = cellToEdges.get(vehicle.h3CellId);
    let matched =
      localCandidates && localCandidates.length > 0
        ? matchFrom(vehicle, localCandidates)
        : null;
    if (!matched && allGeoEdgeIds.length > 0) {
      matched = matchFrom(vehicle, allGeoEdgeIds);
    }
    if (matched) {
      counts.set(matched, (counts.get(matched) ?? 0) + 1);
    }
  }

  const densities = new Map<string, number>();
  for (const [edgeId, edge] of table.edges) {
    const count = counts.get(edgeId) ?? 0;
    densities.set(edgeId, count / ((edge.lengthM / 1000) * edge.lanes));
  }
  return densities;
}

/**
 * 셀별 차량 수를 엣지에 배분해 ρ_e [대/km/차로]를 계산한다(REQ-LW-023, design.md §5.3).
 * 가중치 w(e,c) = 셀 안 길이 × 차로 수, 몫 s(e,c) = w / Σw(·,c), n_e = Σ count_c × s(e,c).
 * geometry가 없는 테이블용 폴백으로 유지한다.
 */
export function computeEdgeDensities(
  cellCounts: ReadonlyMap<string, number>,
  table: EdgeCellTable,
): Map<string, number> {
  const cellWeight = new Map<string, number>();
  for (const edge of table.edges.values()) {
    for (const [cellId, length] of edge.cells) {
      cellWeight.set(
        cellId,
        (cellWeight.get(cellId) ?? 0) + length * edge.lanes,
      );
    }
  }

  const densities = new Map<string, number>();
  for (const [edgeId, edge] of table.edges) {
    let vehicles = 0;
    for (const [cellId, length] of edge.cells) {
      const count = cellCounts.get(cellId) ?? 0;
      if (count > 0) {
        vehicles += (count * length * edge.lanes) / cellWeight.get(cellId)!;
      }
    }
    densities.set(edgeId, vehicles / ((edge.lengthM / 1000) * edge.lanes));
  }
  return densities;
}

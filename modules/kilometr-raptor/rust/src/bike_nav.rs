#![forbid(unsafe_code)]

use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

use crate::raptor::FxBuildHasher;

type FxHashMap<K, V> = HashMap<K, V, FxBuildHasher>;

use crate::foot_router::{
    global_grid_to_lat_lon, lat_lon_to_global_grid, tile_registry, CachedFootTile, NamedWay,
    BRUNNEL_BRIDGE, BRUNNEL_TUNNEL, DEFAULT_EXTENT, ROAD_KIND_CROSSING, ROAD_KIND_CYCLEWAY,
    ROAD_KIND_LIVING_STREET, ROAD_KIND_PATH, ROAD_KIND_PEDESTRIAN, ROAD_KIND_PLATFORM,
    ROAD_KIND_PRIMARY, ROAD_KIND_RESIDENTIAL, ROAD_KIND_SECONDARY, ROAD_KIND_SERVICE,
    ROAD_KIND_STEPS, ROAD_KIND_TERTIARY, ROAD_KIND_TRACK, SEG_FLAG_BIKE_DESIGNATED, SEG_FLAG_MAJOR,
    SEG_FLAG_P1_END, SEG_FLAG_P2_END, SEG_FLAG_STEPS, SEG_FLAG_UNPAVED,
};

pub const BIKE_DETAILED_MAGIC: u32 = 0x424B_4E56; // "BKNV"
pub const WALK_DETAILED_MAGIC: u32 = 0x574B_4E56; // "WKNV"

#[derive(Clone, Copy, PartialEq, Eq)]
enum DetailedProfile {
    Bike,
    Walk,
}

#[derive(Clone, Copy)]
struct BikeNode {
    x: i32,
    y: i32,
    layer: i8,
    brunnel: u8,
    is_endpoint: bool,
}

#[derive(Clone, Copy)]
struct BikeEdge {
    from: usize,
    to: usize,
    len: f64,
    cost: f64,
    ux: f64,
    uy: f64,
    flags: u8,
    road_kind: u8,
    brunnel: u8,
    layer: i8,
    oneway: i8,
    is_reverse_oneway: bool,
}

#[derive(Clone, Copy)]
struct HeapItem {
    f_cost: f64,
    g_cost: f64,
    edge: usize,
}

impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.edge == other.edge && self.f_cost.to_bits() == other.f_cost.to_bits()
    }
}
impl Eq for HeapItem {}
impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapItem {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .f_cost
            .partial_cmp(&self.f_cost)
            .unwrap_or(Ordering::Equal)
            .then_with(|| self.edge.cmp(&other.edge))
    }
}

#[derive(Clone, Copy)]
struct SnapCand {
    edge: usize,
    t: f64,
    px: f64,
    py: f64,
    snap_cost: f64,
    dist: f64,
}

pub struct BikeSegmentMeta {
    pub road_kind: u8,
    pub brunnel: u8,
    pub layer: i8,
    pub unpaved: bool,
    pub oneway: i8,
    pub dismount: bool,
    pub tram_crossing: bool,
    pub major_crossing: bool,
    pub street_name: Option<String>,
    pub branch_count: u8,
    pub branch_angles: Vec<i16>,
    pub is_roundabout_arc: bool,
}

pub struct BikePoiOut {
    pub name: String,
    pub class: String,
    pub subclass: String,
    pub rank: i32,
    pub lat: f64,
    pub lon: f64,
}

pub struct BikeSpotOut {
    pub name: String,
    pub lat: f64,
    pub lon: f64,
}

pub struct BikeDetailedRoute {
    pub coords: Vec<(f64, f64)>,
    pub segments: Vec<BikeSegmentMeta>,
    pub pois: Vec<BikePoiOut>,
    pub waters: Vec<BikeSpotOut>,
    pub parks: Vec<BikeSpotOut>,
}

fn road_kind_str(code: u8) -> &'static str {
    match code {
        ROAD_KIND_CYCLEWAY => "cycleway",
        ROAD_KIND_LIVING_STREET => "living_street",
        ROAD_KIND_RESIDENTIAL => "residential",
        ROAD_KIND_PATH => "path",
        ROAD_KIND_PEDESTRIAN => "pedestrian",
        ROAD_KIND_TERTIARY => "tertiary",
        ROAD_KIND_SECONDARY => "secondary",
        ROAD_KIND_PRIMARY => "primary",
        ROAD_KIND_SERVICE => "service",
        ROAD_KIND_TRACK => "track",
        ROAD_KIND_STEPS => "steps",
        ROAD_KIND_CROSSING => "crossing",
        ROAD_KIND_PLATFORM => "platform",
        _ => "unknown",
    }
}

fn brunnel_str(code: u8) -> &'static str {
    match code {
        BRUNNEL_BRIDGE => "bridge",
        BRUNNEL_TUNNEL => "tunnel",
        _ => "surface",
    }
}

fn turn_penalty(profile: DetailedProfile, e1: &BikeEdge, e2: &BikeEdge) -> f64 {
    if e2.from == e1.to && e2.to == e1.from {
        return match profile {
            DetailedProfile::Bike => 320.0,
            DetailedProfile::Walk => 180.0,
        };
    }
    let cos_a = (e1.ux * e2.ux + e1.uy * e2.uy).clamp(-1.0, 1.0);
    let long_pair = e1.len > 4.5 && e2.len > 4.5;
    match profile {
        DetailedProfile::Bike => {
            let mut pen = if cos_a < -0.5 {
                65.0
            } else if cos_a < 0.35 && long_pair {
                14.0
            } else if cos_a < 0.75 {
                (0.75 - cos_a) * 6.0
            } else {
                0.0
            };
            // Lewoskręt przez ruch przeciwny na ruchliwej arterii bez infrastruktury rowerowej.
            if (e1.flags & SEG_FLAG_MAJOR) != 0
                && (e1.flags & SEG_FLAG_BIKE_DESIGNATED) == 0
                && (e2.flags & SEG_FLAG_BIKE_DESIGNATED) == 0
                && long_pair
            {
                let cross = e1.ux * e2.uy - e1.uy * e2.ux;
                if cross < -0.35 {
                    pen += 38.0;
                }
            }
            // Wygładź zbędne skakanie między jezdnią a chodnikiem/ciągiem pieszym.
            let is_foot1 = matches!(e1.road_kind, ROAD_KIND_PEDESTRIAN | ROAD_KIND_PATH)
                && (e1.flags & SEG_FLAG_BIKE_DESIGNATED) == 0;
            let is_foot2 = matches!(e2.road_kind, ROAD_KIND_PEDESTRIAN | ROAD_KIND_PATH)
                && (e2.flags & SEG_FLAG_BIKE_DESIGNATED) == 0;
            if is_foot1 != is_foot2 && long_pair {
                pen += 12.0;
            }
            pen
        }
        DetailedProfile::Walk => {
            if cos_a < -0.5 {
                24.0
            } else if cos_a < 0.35 && long_pair {
                4.5
            } else if cos_a < 0.75 {
                (0.75 - cos_a) * 2.0
            } else {
                0.0
            }
        }
    }
}

fn point_to_seg_dist_sq(px: f64, py: f64, x1: f64, y1: f64, x2: f64, y2: f64) -> f64 {
    let dx = x2 - x1;
    let dy = y2 - y1;
    let len_sq = dx * dx + dy * dy;
    let t = if len_sq > 1e-6 {
        (((px - x1) * dx + (py - y1) * dy) / len_sq).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let cx = x1 + t * dx;
    let cy = y1 + t * dy;
    (px - cx) * (px - cx) + (py - cy) * (py - cy)
}

fn match_street_name(
    mx: f64,
    my: f64,
    ux: f64,
    uy: f64,
    seg_kind: u8,
    ways: &[&NamedWay],
) -> Option<String> {
    let mut best_score = f64::INFINITY;
    let mut best_name: Option<&str> = None;

    for way in ways {
        if way.pts.len() < 2 {
            continue;
        }
        for w in way.pts.windows(2) {
            let x1 = f64::from(w[0].0);
            let y1 = f64::from(w[0].1);
            let x2 = f64::from(w[1].0);
            let y2 = f64::from(w[1].1);
            // Szybkie odrzucenie bboxem: ~45 m (120 jednostek siatki z14).
            if mx < x1.min(x2) - 120.0
                || mx > x1.max(x2) + 120.0
                || my < y1.min(y2) - 120.0
                || my > y1.max(y2) + 120.0
            {
                continue;
            }
            let d2 = point_to_seg_dist_sq(mx, my, x1, y1, x2, y2);
            if d2 > 120.0 * 120.0 {
                continue;
            }
            let wx = x2 - x1;
            let wy = y2 - y1;
            let wlen = wx.hypot(wy);
            if wlen < 1.0 {
                continue;
            }
            let align = ((wx * ux + wy * uy) / wlen).abs().clamp(0.0, 1.0);
            // Odrzucamy ulice poprzeczne na skrzyżowaniach (wymagamy zbieżnego kierunku).
            if align < 0.62 {
                continue;
            }
            let dist = d2.sqrt();
            // Dla drogi rowerowej obok głównej ulicy pozwalamy na większy offset boczny (~35 m).
            let max_dist = if seg_kind == ROAD_KIND_CYCLEWAY {
                105.0
            } else {
                48.0
            };
            if dist > max_dist {
                continue;
            }
            let kind_bonus = if way.road_kind == seg_kind { -4.0 } else { 0.0 };
            let score = dist + (1.0 - align) * 45.0 + kind_bonus;
            if score < best_score {
                best_score = score;
                best_name = Some(way.name.as_str());
            }
        }
    }

    best_name.map(str::to_owned)
}

fn try_route_detailed(
    tiles: &[CachedFootTile],
    g_waypoints: &[(i32, i32)],
    margin: i32,
    profile: DetailedProfile,
) -> Option<BikeDetailedRoute> {
    let mut min_x = i32::MAX;
    let mut max_x = i32::MIN;
    let mut min_y = i32::MAX;
    let mut max_y = i32::MIN;
    for &(gx, gy) in g_waypoints {
        min_x = min_x.min(gx);
        max_x = max_x.max(gx);
        min_y = min_y.min(gy);
        max_y = max_y.max(gy);
    }
    min_x -= margin;
    max_x += margin;
    min_y -= margin;
    max_y += margin;

    let mut node_grid: FxHashMap<i64, u32> =
        FxHashMap::with_capacity_and_hasher(4096, FxBuildHasher::default());
    let mut grid_next: Vec<u32> = Vec::with_capacity(4096);
    let mut nodes: Vec<BikeNode> = Vec::with_capacity(4096);
    let mut out_edges: Vec<Vec<usize>> = Vec::with_capacity(4096);
    let mut edges: Vec<BikeEdge> = Vec::with_capacity(12288);
    let mut seen_pair: FxHashMap<(usize, usize), usize> =
        FxHashMap::with_capacity_and_hasher(8192, FxBuildHasher::default());

    #[allow(clippy::too_many_arguments)]
    fn get_or_insert(
        x: i32,
        y: i32,
        layer: i8,
        brunnel: u8,
        is_endpoint: bool,
        node_grid: &mut FxHashMap<i64, u32>,
        grid_next: &mut Vec<u32>,
        nodes: &mut Vec<BikeNode>,
        out_edges: &mut Vec<Vec<usize>>,
    ) -> usize {
        let bx = x >> 2;
        let by = y >> 2;
        for dx in -1..=1 {
            for dy in -1..=1 {
                let key = (i64::from(bx + dx) << 32) | i64::from((by + dy) as u32);
                if let Some(&head) = node_grid.get(&key) {
                    let mut cur = head;
                    while cur != u32::MAX {
                        let id = cur as usize;
                        let n = nodes[id];
                        let ddx = i64::from(n.x - x);
                        let ddy = i64::from(n.y - y);
                        let d2 = ddx * ddx + ddy * ddy;
                        let same_level = n.layer == layer && n.brunnel == brunnel;
                        let allow_merge = d2 <= 9
                            && (same_level
                                || (n.is_endpoint && is_endpoint)
                                || (d2 <= 1 && (n.is_endpoint || is_endpoint)));
                        if allow_merge {
                            if is_endpoint && !n.is_endpoint {
                                nodes[id].is_endpoint = true;
                            }
                            return id;
                        }
                        cur = grid_next[id];
                    }
                }
            }
        }
        let id = nodes.len();
        nodes.push(BikeNode {
            x,
            y,
            layer,
            brunnel,
            is_endpoint,
        });
        out_edges.push(Vec::with_capacity(4));
        let key = (i64::from(bx) << 32) | i64::from(by as u32);
        let prev = node_grid.insert(key, id as u32).unwrap_or(u32::MAX);
        grid_next.push(prev);
        id
    }

    for tile in tiles {
        let tx_min = tile.tx * DEFAULT_EXTENT;
        let tx_max = (tile.tx + 1) * DEFAULT_EXTENT;
        let ty_min = tile.ty * DEFAULT_EXTENT;
        let ty_max = (tile.ty + 1) * DEFAULT_EXTENT;
        if tx_max + 128 < min_x
            || tx_min - 128 > max_x
            || ty_max + 128 < min_y
            || ty_min - 128 > max_y
        {
            continue;
        }
        let source_segs = match profile {
            DetailedProfile::Bike => &tile.bikes,
            DetailedProfile::Walk => &tile.segs,
        };
        for s in source_segs {
            if s.x1.max(s.x2) < min_x
                || s.x1.min(s.x2) > max_x
                || s.y1.max(s.y2) < min_y
                || s.y1.min(s.y2) > max_y
            {
                continue;
            }
            let mx = (s.x1 + s.x2) / 2;
            let my = (s.y1 + s.y2) / 2;
            if mx < tx_min - 2 || mx > tx_max + 2 || my < ty_min - 2 || my > ty_max + 2 {
                continue;
            }
            let u = get_or_insert(
                s.x1,
                s.y1,
                s.layer,
                s.brunnel,
                (s.flags & SEG_FLAG_P1_END) != 0,
                &mut node_grid,
                &mut grid_next,
                &mut nodes,
                &mut out_edges,
            );
            let v = get_or_insert(
                s.x2,
                s.y2,
                s.layer,
                s.brunnel,
                (s.flags & SEG_FLAG_P2_END) != 0,
                &mut node_grid,
                &mut grid_next,
                &mut nodes,
                &mut out_edges,
            );
            if u == v {
                continue;
            }
            let dx = f64::from(nodes[v].x - nodes[u].x);
            let dy = f64::from(nodes[v].y - nodes[u].y);
            let len = dx.hypot(dy);
            if len < 0.25 {
                continue;
            }
            let ux = dx / len;
            let uy = dy / len;

            let push_dir = |from: usize,
                            to: usize,
                            dux: f64,
                            duy: f64,
                            is_rev: bool,
                            edges: &mut Vec<BikeEdge>,
                            out_edges: &mut Vec<Vec<usize>>,
                            seen_pair: &mut FxHashMap<(usize, usize), usize>| {
                let mut c = len * (f64::from(s.weight_milli) * 0.001);
                if is_rev {
                    c *= 4.2;
                }
                if let Some(&prev_idx) = seen_pair.get(&(from, to)) {
                    if c < edges[prev_idx].cost {
                        edges[prev_idx] = BikeEdge {
                            from,
                            to,
                            len,
                            cost: c,
                            ux: dux,
                            uy: duy,
                            flags: s.flags,
                            road_kind: s.road_kind,
                            brunnel: s.brunnel,
                            layer: s.layer,
                            oneway: s.oneway,
                            is_reverse_oneway: is_rev,
                        };
                    }
                    return;
                }
                let eid = edges.len();
                edges.push(BikeEdge {
                    from,
                    to,
                    len,
                    cost: c,
                    ux: dux,
                    uy: duy,
                    flags: s.flags,
                    road_kind: s.road_kind,
                    brunnel: s.brunnel,
                    layer: s.layer,
                    oneway: s.oneway,
                    is_reverse_oneway: is_rev,
                });
                out_edges[from].push(eid);
                seen_pair.insert((from, to), eid);
            };

            let rev_uv = profile == DetailedProfile::Bike && s.oneway < 0;
            let rev_vu = profile == DetailedProfile::Bike && s.oneway > 0;
            push_dir(u, v, ux, uy, rev_uv, &mut edges, &mut out_edges, &mut seen_pair);
            push_dir(v, u, -ux, -uy, rev_vu, &mut edges, &mut out_edges, &mut seen_pair);
        }
    }

    if nodes.is_empty() || edges.is_empty() {
        return None;
    }

    let snap = |gx: i32, gy: i32| -> Vec<SnapCand> {
        let fx = f64::from(gx);
        let fy = f64::from(gy);
        let mut cands: Vec<SnapCand> = Vec::with_capacity(32);
        for (eid, e) in edges.iter().enumerate() {
            let x1 = f64::from(nodes[e.from].x);
            let y1 = f64::from(nodes[e.from].y);
            let x2 = f64::from(nodes[e.to].x);
            let y2 = f64::from(nodes[e.to].y);
            if fx < x1.min(x2) - 420.0
                || fx > x1.max(x2) + 420.0
                || fy < y1.min(y2) - 420.0
                || fy > y1.max(y2) + 420.0
            {
                continue;
            }
            let dx = x2 - x1;
            let dy = y2 - y1;
            let len_sq = dx * dx + dy * dy;
            let t = if len_sq > 0.0 {
                (((fx - x1) * dx + (fy - y1) * dy) / len_sq).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let px = x1 + t * dx;
            let py = y1 + t * dy;
            let d = (fx - px).hypot(fy - py);
            if d > 420.0 {
                continue;
            }
            let mut bias = match profile {
                DetailedProfile::Bike => {
                    if (e.flags & SEG_FLAG_BIKE_DESIGNATED) != 0 {
                        0.0
                    } else if (e.flags & SEG_FLAG_STEPS) != 0 {
                        80.0
                    } else {
                        4.0
                    }
                }
                DetailedProfile::Walk => {
                    if e.road_kind == ROAD_KIND_PEDESTRIAN
                        || e.road_kind == ROAD_KIND_PATH
                        || e.road_kind == ROAD_KIND_CROSSING
                    {
                        0.0
                    } else if (e.flags & SEG_FLAG_MAJOR) != 0 {
                        12.0
                    } else {
                        3.0
                    }
                }
            };
            if e.is_reverse_oneway {
                bias += 28.0;
            }
            cands.push(SnapCand {
                edge: eid,
                t,
                px,
                py,
                snap_cost: d + bias,
                dist: d,
            });
        }
        cands.sort_by(|a, b| a.snap_cost.partial_cmp(&b.snap_cost).unwrap_or(Ordering::Equal));
        cands.truncate(16);
        cands
    };

    let mut path_pts: Vec<(f64, f64)> = Vec::with_capacity(128);
    let mut path_edges: Vec<(usize, usize)> = Vec::with_capacity(128); // (edge_idx, end_node_or_max)

    let mut edge_dist = vec![f64::INFINITY; edges.len()];
    let mut edge_prev = vec![usize::MAX; edges.len()];
    let mut edge_origin = vec![usize::MAX; edges.len()];
    let mut is_target_edge = vec![0_u8; edges.len()];
    let mut touched: Vec<usize> = Vec::with_capacity(1024);
    let mut heap: BinaryHeap<HeapItem> = BinaryHeap::with_capacity(1024);
    let h_weight = match profile {
        DetailedProfile::Bike => 0.73,
        DetailedProfile::Walk => 0.94,
    };

    for step in 0..g_waypoints.len() - 1 {
        let from_cands = snap(g_waypoints[step].0, g_waypoints[step].1);
        let to_cands = snap(g_waypoints[step + 1].0, g_waypoints[step + 1].1);
        if from_cands.is_empty() || to_cands.is_empty() {
            return None;
        }
        let ft_x = f64::from(g_waypoints[step + 1].0);
        let ft_y = f64::from(g_waypoints[step + 1].1);
        let max_cand_d = to_cands.iter().map(|c| c.dist).fold(0.0_f64, f64::max);

        for bc in &to_cands {
            is_target_edge[bc.edge] = 1;
        }

        let mut best_g = f64::INFINITY;
        let mut best_bi = usize::MAX;
        let mut best_prev_e = usize::MAX;
        let mut best_origin = usize::MAX;
        let mut best_same = false;

        for (ai, ac) in from_cands.iter().enumerate() {
            if is_target_edge[ac.edge] != 0 {
                let e = &edges[ac.edge];
                for (bi, bc) in to_cands.iter().enumerate() {
                    if bc.edge == ac.edge && bc.t >= ac.t - 1e-6 {
                        let g = ac.snap_cost + (bc.t - ac.t).max(0.0) * e.cost + bc.snap_cost;
                        if g < best_g {
                            best_g = g;
                            best_bi = bi;
                            best_prev_e = usize::MAX;
                            best_origin = ai;
                            best_same = true;
                        }
                    }
                }
            }
        }

        for &eid in &touched {
            edge_dist[eid] = f64::INFINITY;
            edge_prev[eid] = usize::MAX;
            edge_origin[eid] = usize::MAX;
        }
        touched.clear();
        heap.clear();

        let h_node = |nid: usize| -> f64 {
            let n = nodes[nid];
            ((f64::from(n.x) - ft_x).hypot(f64::from(n.y) - ft_y) - max_cand_d).max(0.0) * h_weight
        };

        for (ai, ac) in from_cands.iter().enumerate() {
            let e = &edges[ac.edge];
            let g0 = ac.snap_cost + (1.0 - ac.t) * e.cost;
            if g0 < edge_dist[ac.edge] {
                if !edge_dist[ac.edge].is_finite() {
                    touched.push(ac.edge);
                }
                edge_dist[ac.edge] = g0;
                edge_prev[ac.edge] = usize::MAX;
                edge_origin[ac.edge] = ai;
                heap.push(HeapItem {
                    f_cost: g0 + h_node(e.to),
                    g_cost: g0,
                    edge: ac.edge,
                });
            }
        }

        let mut expansions = 0_usize;
        while let Some(HeapItem {
            f_cost,
            g_cost,
            edge: eid,
        }) = heap.pop()
        {
            if g_cost > edge_dist[eid] {
                continue;
            }
            if best_g.is_finite() && f_cost > best_g + 40.0 {
                break;
            }
            expansions += 1;
            if expansions > 60_000 && best_g.is_finite() {
                break;
            }
            let e1 = edges[eid];
            let orig = edge_origin[eid];
            let u = e1.to;
            for &next_eid in &out_edges[u] {
                let e2 = edges[next_eid];
                let tpen = turn_penalty(profile, &e1, &e2);
                if is_target_edge[next_eid] != 0 {
                    for (bi, bc) in to_cands.iter().enumerate() {
                        if bc.edge == next_eid {
                            let total = g_cost + tpen + bc.t * e2.cost + bc.snap_cost;
                            if total < best_g {
                                best_g = total;
                                best_bi = bi;
                                best_prev_e = eid;
                                best_origin = orig;
                                best_same = false;
                            }
                        }
                    }
                }
                let ng = g_cost + tpen + e2.cost;
                if ng < edge_dist[next_eid] {
                    if !edge_dist[next_eid].is_finite() {
                        touched.push(next_eid);
                    }
                    edge_dist[next_eid] = ng;
                    edge_prev[next_eid] = eid;
                    edge_origin[next_eid] = orig;
                    heap.push(HeapItem {
                        f_cost: ng + h_node(e2.to),
                        g_cost: ng,
                        edge: next_eid,
                    });
                }
            }
        }

        for bc in &to_cands {
            is_target_edge[bc.edge] = 0;
        }

        if !best_g.is_finite() || best_bi == usize::MAX || best_origin == usize::MAX {
            return None;
        }

        let ac = from_cands[best_origin];
        let bc = to_cands[best_bi];
        if best_same {
            if path_pts.is_empty() {
                path_pts.push((ac.px, ac.py));
            }
            path_pts.push((bc.px, bc.py));
            path_edges.push((ac.edge, usize::MAX));
        } else {
            let mut chain_edges: Vec<usize> = Vec::with_capacity(64);
            chain_edges.push(bc.edge);
            let mut cur = best_prev_e;
            while cur != usize::MAX {
                chain_edges.push(cur);
                cur = edge_prev[cur];
            }
            chain_edges.reverse();

            if path_pts.is_empty() {
                path_pts.push((ac.px, ac.py));
            }
            for (ci, &eid) in chain_edges.iter().enumerate() {
                let is_last = ci + 1 == chain_edges.len();
                let end_pt = if is_last {
                    (bc.px, bc.py)
                } else {
                    let n = nodes[edges[eid].to];
                    (f64::from(n.x), f64::from(n.y))
                };
                if let Some(&prev_pt) = path_pts.last() {
                    if (end_pt.0 - prev_pt.0).hypot(end_pt.1 - prev_pt.1) < 0.8 {
                        continue;
                    }
                }
                path_pts.push(end_pt);
                let end_node = if is_last { usize::MAX } else { edges[eid].to };
                path_edges.push((eid, end_node));
            }
        }
    }

    if path_pts.len() < 2 || path_edges.len() + 1 != path_pts.len() {
        return None;
    }

    // Zbieramy nazwy ulic z kafelków leżących w bboxie wyznaczonej trasy.
    let mut r_min_x = f64::INFINITY;
    let mut r_max_x = f64::NEG_INFINITY;
    let mut r_min_y = f64::INFINITY;
    let mut r_max_y = f64::NEG_INFINITY;
    for &(x, y) in &path_pts {
        r_min_x = r_min_x.min(x);
        r_max_x = r_max_x.max(x);
        r_min_y = r_min_y.min(y);
        r_max_y = r_max_y.max(y);
    }

    // Indeks przestrzenny nazw ulic i torów tramwajowych (komórka 256 jednostek z14 ≈ 95 m),
    // eliminuje skan O(N_seg * N_ways) dla tras z setkami segmentów.
    let mut candidate_ways: Vec<&NamedWay> = Vec::with_capacity(256);
    let mut way_grid: FxHashMap<i64, Vec<usize>> =
        FxHashMap::with_capacity_and_hasher(512, FxBuildHasher::default());
    let mut tram_segs: Vec<(f64, f64, f64, f64)> = Vec::with_capacity(64);
    let mut tram_grid: FxHashMap<i64, Vec<usize>> =
        FxHashMap::with_capacity_and_hasher(128, FxBuildHasher::default());

    for tile in tiles {
        let tx_min = f64::from(tile.tx * DEFAULT_EXTENT) - 180.0;
        let tx_max = f64::from((tile.tx + 1) * DEFAULT_EXTENT) + 180.0;
        let ty_min = f64::from(tile.ty * DEFAULT_EXTENT) - 180.0;
        let ty_max = f64::from((tile.ty + 1) * DEFAULT_EXTENT) + 180.0;
        if tx_max < r_min_x || tx_min > r_max_x || ty_max < r_min_y || ty_min > r_max_y {
            continue;
        }
        for w in &tile.names {
            if w.pts.len() < 2 {
                continue;
            }
            let mut wmin_x = i32::MAX;
            let mut wmax_x = i32::MIN;
            let mut wmin_y = i32::MAX;
            let mut wmax_y = i32::MIN;
            for &(px, py) in &w.pts {
                wmin_x = wmin_x.min(px);
                wmax_x = wmax_x.max(px);
                wmin_y = wmin_y.min(py);
                wmax_y = wmax_y.max(py);
            }
            if f64::from(wmax_x) < r_min_x - 140.0
                || f64::from(wmin_x) > r_max_x + 140.0
                || f64::from(wmax_y) < r_min_y - 140.0
                || f64::from(wmin_y) > r_max_y + 140.0
            {
                continue;
            }
            let wid = candidate_ways.len();
            candidate_ways.push(w);
            let gx0 = (wmin_x - 120) >> 8;
            let gx1 = (wmax_x + 120) >> 8;
            let gy0 = (wmin_y - 120) >> 8;
            let gy1 = (wmax_y + 120) >> 8;
            for gx in gx0..=gx1 {
                for gy in gy0..=gy1 {
                    let key = (i64::from(gx) << 32) | i64::from(gy as u32);
                    way_grid.entry(key).or_default().push(wid);
                }
            }
        }
        for s in &tile.trams {
            let x1 = f64::from(s.x1);
            let y1 = f64::from(s.y1);
            let x2 = f64::from(s.x2);
            let y2 = f64::from(s.y2);
            if x1.max(x2) < r_min_x - 32.0
                || x1.min(x2) > r_max_x + 32.0
                || y1.max(y2) < r_min_y - 32.0
                || y1.min(y2) > r_max_y + 32.0
            {
                continue;
            }
            let tid = tram_segs.len();
            tram_segs.push((x1, y1, x2, y2));
            let gx0 = (s.x1.min(s.x2) - 24) >> 8;
            let gx1 = (s.x1.max(s.x2) + 24) >> 8;
            let gy0 = (s.y1.min(s.y2) - 24) >> 8;
            let gy1 = (s.y1.max(s.y2) + 24) >> 8;
            for gx in gx0..=gx1 {
                for gy in gy0..=gy1 {
                    let key = (i64::from(gx) << 32) | i64::from(gy as u32);
                    tram_grid.entry(key).or_default().push(tid);
                }
            }
        }
    }

    let mut local_ways: Vec<&NamedWay> = Vec::with_capacity(32);
    let mut segments: Vec<BikeSegmentMeta> = Vec::with_capacity(path_edges.len());
    for (idx, &(eid, end_node)) in path_edges.iter().enumerate() {
        let e = edges[eid];
        let p0 = path_pts[idx];
        let p1 = path_pts[idx + 1];
        let mx = (p0.0 + p1.0) * 0.5;
        let my = (p0.1 + p1.1) * 0.5;
        let dx = p1.0 - p0.0;
        let dy = p1.1 - p0.1;
        let dlen = dx.hypot(dy).max(1e-6);
        let ux = dx / dlen;
        let uy = dy / dlen;

        let wkey = (i64::from((mx as i32) >> 8) << 32) | i64::from(((my as i32) >> 8) as u32);
        let street_name = if let Some(ids) = way_grid.get(&wkey) {
            local_ways.clear();
            for &wid in ids {
                local_ways.push(candidate_ways[wid]);
            }
            match_street_name(mx, my, ux, uy, e.road_kind, &local_ways)
        } else {
            None
        };

        let tkey = (i64::from((p1.0 as i32) >> 8) << 32) | i64::from(((p1.1 as i32) >> 8) as u32);
        let tram_crossing = tram_grid.get(&tkey).is_some_and(|ids| {
            const TRAM_RADIUS_SQ: f64 = 22.0 * 22.0;
            ids.iter().any(|&tid| {
                let (x1, y1, x2, y2) = tram_segs[tid];
                p1.0 >= x1.min(x2) - 24.0
                    && p1.0 <= x1.max(x2) + 24.0
                    && p1.1 >= y1.min(y2) - 24.0
                    && p1.1 <= y1.max(y2) + 24.0
                    && point_to_seg_dist_sq(p1.0, p1.1, x1, y1, x2, y2) <= TRAM_RADIUS_SQ
            })
        });

        let mut branch_angles: Vec<i16> = Vec::new();
        let mut major_crossing = false;
        let mut is_roundabout_arc = false;

        if end_node != usize::MAX {
            let mut unique_dirs: Vec<(f64, f64)> = Vec::new();
            for &oeid in &out_edges[end_node] {
                let oe = edges[oeid];
                // Pomijamy krawędź powrotną do poprzedniego węzła.
                if oe.to == e.from {
                    continue;
                }
                if (oe.flags & SEG_FLAG_MAJOR) != 0 && (e.flags & SEG_FLAG_MAJOR) == 0 {
                    major_crossing = true;
                }
                if oe.oneway != 0 && e.oneway != 0 && oe.len < 65.0 && e.len < 65.0 {
                    let cross = ux * oe.uy - uy * oe.ux;
                    // Ruch prawostronny w Polsce: na rondzie jedziemy przeciwnie do wskazówek zegara
                    // (w siatce y w dół to ujemny iloczyn wektorowy).
                    if cross < -0.15 {
                        is_roundabout_arc = true;
                    }
                }
                if unique_dirs
                    .iter()
                    .any(|&(ax, ay)| ax * oe.ux + ay * oe.uy > 0.94)
                {
                    continue;
                }
                unique_dirs.push((oe.ux, oe.uy));
                // Kąt skrętu w układzie ekranowym (y rośnie na południe):
                // dodatni = w prawo, ujemny = w lewo.
                let cross = ux * oe.uy - uy * oe.ux;
                let dot = ux * oe.ux + uy * oe.uy;
                let deg = cross.atan2(dot).to_degrees().round() as i16;
                branch_angles.push(deg);
            }
            branch_angles.sort_unstable();
        }

        let branch_count = branch_angles.len().min(12) as u8;
        segments.push(BikeSegmentMeta {
            road_kind: e.road_kind,
            brunnel: e.brunnel,
            layer: e.layer,
            unpaved: (e.flags & SEG_FLAG_UNPAVED) != 0,
            oneway: e.oneway,
            dismount: profile == DetailedProfile::Bike && (e.flags & SEG_FLAG_STEPS) != 0,
            tram_crossing,
            major_crossing,
            street_name,
            branch_count,
            branch_angles,
            is_roundabout_arc: profile == DetailedProfile::Bike && is_roundabout_arc,
        });
    }

    // Zbieramy POI, rzeki i parki w korytarzu ~75 m (200 jednostek siatki z14) wokół trasy.
    const POI_CORRIDOR_SQ: f64 = 200.0 * 200.0;
    const WATER_CORRIDOR_SQ: f64 = 380.0 * 380.0;
    let mut pois: Vec<BikePoiOut> = Vec::new();
    let mut seen_pois: HashMap<String, (i32, i32)> = HashMap::new();
    let mut waters: Vec<BikeSpotOut> = Vec::new();
    let mut seen_waters: HashMap<String, bool> = HashMap::new();
    let mut parks: Vec<BikeSpotOut> = Vec::new();
    let mut seen_parks: HashMap<String, bool> = HashMap::new();

    let min_dist_to_route_sq = |px: f64, py: f64| -> f64 {
        let mut best = f64::INFINITY;
        for w in path_pts.windows(2) {
            let d2 = point_to_seg_dist_sq(px, py, w[0].0, w[0].1, w[1].0, w[1].1);
            if d2 < best {
                best = d2;
            }
        }
        best
    };

    for tile in tiles {
        let tx_min = f64::from(tile.tx * DEFAULT_EXTENT) - 420.0;
        let tx_max = f64::from((tile.tx + 1) * DEFAULT_EXTENT) + 420.0;
        let ty_min = f64::from(tile.ty * DEFAULT_EXTENT) - 420.0;
        let ty_max = f64::from((tile.ty + 1) * DEFAULT_EXTENT) + 420.0;
        if tx_max < r_min_x || tx_min > r_max_x || ty_max < r_min_y || ty_min > r_max_y {
            continue;
        }
        for p in &tile.pois {
            let px = f64::from(p.gx);
            let py = f64::from(p.gy);
            if px < r_min_x - 210.0
                || px > r_max_x + 210.0
                || py < r_min_y - 210.0
                || py > r_max_y + 210.0
            {
                continue;
            }
            if min_dist_to_route_sq(px, py) > POI_CORRIDOR_SQ {
                continue;
            }
            let dedup_key = format!("{}|{}", p.name.to_lowercase(), p.subclass);
            if let Some(&(prev_x, prev_y)) = seen_pois.get(&dedup_key) {
                let ddx = i64::from(prev_x - p.gx);
                let ddy = i64::from(prev_y - p.gy);
                if ddx * ddx + ddy * ddy < 160 * 160 {
                    continue;
                }
            }
            seen_pois.insert(dedup_key, (p.gx, p.gy));
            let (lat, lon) = global_grid_to_lat_lon(px, py);
            pois.push(BikePoiOut {
                name: p.name.clone(),
                class: p.class.clone(),
                subclass: p.subclass.clone(),
                rank: p.rank,
                lat,
                lon,
            });
        }
        for w in &tile.waters {
            let px = f64::from(w.gx);
            let py = f64::from(w.gy);
            if min_dist_to_route_sq(px, py) <= WATER_CORRIDOR_SQ
                && !seen_waters.contains_key(&w.name)
            {
                seen_waters.insert(w.name.clone(), true);
                let (lat, lon) = global_grid_to_lat_lon(px, py);
                waters.push(BikeSpotOut {
                    name: w.name.clone(),
                    lat,
                    lon,
                });
            }
        }
        for pk in &tile.parks {
            let px = f64::from(pk.gx);
            let py = f64::from(pk.gy);
            if min_dist_to_route_sq(px, py) <= WATER_CORRIDOR_SQ
                && !seen_parks.contains_key(&pk.name)
            {
                seen_parks.insert(pk.name.clone(), true);
                let (lat, lon) = global_grid_to_lat_lon(px, py);
                parks.push(BikeSpotOut {
                    name: pk.name.clone(),
                    lat,
                    lon,
                });
            }
        }
    }

    let coords: Vec<(f64, f64)> = path_pts
        .into_iter()
        .map(|(gx, gy)| global_grid_to_lat_lon(gx, gy))
        .collect();

    Some(BikeDetailedRoute {
        coords,
        segments,
        pois,
        waters,
        parks,
    })
}

fn route_detailed_with_profile(
    waypoints: &[(f64, f64)],
    profile: DetailedProfile,
) -> Option<BikeDetailedRoute> {
    if waypoints.len() < 2 {
        return None;
    }
    let g_waypoints: Vec<(i32, i32)> = waypoints
        .iter()
        .map(|&(lat, lon)| lat_lon_to_global_grid(lat, lon))
        .collect();
    let Ok(guard) = tile_registry().lock() else {
        return None;
    };
    if guard.is_empty() {
        return None;
    }
    if let Some(res) = try_route_detailed(&guard, &g_waypoints, 1600, profile) {
        return Some(res);
    }
    try_route_detailed(&guard, &g_waypoints, 3800, profile)
}

pub fn route_bike_detailed(waypoints: &[(f64, f64)]) -> Option<BikeDetailedRoute> {
    route_detailed_with_profile(waypoints, DetailedProfile::Bike)
}

pub fn route_walk_detailed(waypoints: &[(f64, f64)]) -> Option<BikeDetailedRoute> {
    route_detailed_with_profile(waypoints, DetailedProfile::Walk)
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Komenda 34: przyjmuje [magic:u32][count:u32][lat:f64, lon:f64]*count
/// (BIKE_DETAILED_MAGIC dla roweru, WALK_DETAILED_MAGIC dla pieszego),
/// zwraca JSON z geometrią, metadanymi segmentów, topologią skrzyżowań i POI.
pub fn handle_bike_route_detailed_cmd(payload: &[u8]) -> Vec<u8> {
    if payload.len() < 8 {
        return Vec::new();
    }
    let magic = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
    let profile = match magic {
        BIKE_DETAILED_MAGIC => DetailedProfile::Bike,
        WALK_DETAILED_MAGIC => DetailedProfile::Walk,
        _ => return Vec::new(),
    };
    let count = u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]) as usize;
    if count < 2 || payload.len() < 8 + count * 16 {
        return Vec::new();
    }
    let mut waypoints = Vec::with_capacity(count);
    let mut offset = 8;
    for _ in 0..count {
        let lat = f64::from_le_bytes(payload[offset..offset + 8].try_into().unwrap_or([0; 8]));
        let lon =
            f64::from_le_bytes(payload[offset + 8..offset + 16].try_into().unwrap_or([0; 8]));
        offset += 16;
        if !lat.is_finite() || !lon.is_finite() {
            return Vec::new();
        }
        waypoints.push((lat, lon));
    }

    let Some(res) = route_detailed_with_profile(&waypoints, profile) else {
        return Vec::new();
    };

    let mut json = String::with_capacity(4096);
    json.push_str("{\"coords\":[");
    for (i, &(lat, lon)) in res.coords.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str(&format!("[{lat:.6},{lon:.6}]"));
    }
    json.push_str("],\"segments\":[");
    for (i, s) in res.segments.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str("{\"roadKind\":");
        push_json_str(&mut json, road_kind_str(s.road_kind));
        json.push_str(",\"brunnel\":");
        push_json_str(&mut json, brunnel_str(s.brunnel));
        json.push_str(&format!(
            ",\"layer\":{},\"unpaved\":{},\"oneway\":{},\"dismount\":{},\"tramCrossing\":{},\"majorCrossing\":{},\"branchCount\":{},\"roundabout\":{},\"branchAngles\":[",
            s.layer,
            s.unpaved,
            s.oneway,
            s.dismount,
            s.tram_crossing,
            s.major_crossing,
            s.branch_count,
            s.is_roundabout_arc
        ));
        for (ai, &ang) in s.branch_angles.iter().enumerate() {
            if ai > 0 {
                json.push(',');
            }
            json.push_str(&ang.to_string());
        }
        json.push_str("],\"streetName\":");
        if let Some(ref name) = s.street_name {
            push_json_str(&mut json, name);
        } else {
            json.push_str("null");
        }
        json.push('}');
    }
    json.push_str("],\"pois\":[");
    for (i, p) in res.pois.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str("{\"name\":");
        push_json_str(&mut json, &p.name);
        json.push_str(",\"class\":");
        push_json_str(&mut json, &p.class);
        json.push_str(",\"subclass\":");
        push_json_str(&mut json, &p.subclass);
        json.push_str(&format!(
            ",\"rank\":{},\"lat\":{:.6},\"lon\":{:.6}}}",
            p.rank, p.lat, p.lon
        ));
    }
    json.push_str("],\"waters\":[");
    for (i, w) in res.waters.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str("{\"name\":");
        push_json_str(&mut json, &w.name);
        json.push_str(&format!(",\"lat\":{:.6},\"lon\":{:.6}}}", w.lat, w.lon));
    }
    json.push_str("],\"parks\":[");
    for (i, pk) in res.parks.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str("{\"name\":");
        push_json_str(&mut json, &pk.name);
        json.push_str(&format!(",\"lat\":{:.6},\"lon\":{:.6}}}", pk.lat, pk.lon));
    }
    json.push_str("]}");
    json.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::foot_router::{clear_foot_tiles, load_foot_tile, FOOT_TILE_TEST_LOCK};

    fn push_varint(buf: &mut Vec<u8>, mut val: u64) {
        loop {
            let mut byte = (val & 0x7f) as u8;
            val >>= 7;
            if val != 0 {
                byte |= 0x80;
            }
            buf.push(byte);
            if val == 0 {
                break;
            }
        }
    }

    fn zigzag32(n: i32) -> u64 {
        ((n << 1) ^ (n >> 31)) as u32 as u64
    }

    fn encode_str_val(s: &[u8]) -> Vec<u8> {
        let mut v = Vec::new();
        push_varint(&mut v, (1 << 3) | 2);
        push_varint(&mut v, s.len() as u64);
        v.extend_from_slice(s);
        v
    }

    fn encode_layer(
        name: &[u8],
        keys: &[&[u8]],
        vals: &[Vec<u8>],
        feats: &[Vec<u8>],
    ) -> Vec<u8> {
        let mut layer = Vec::new();
        push_varint(&mut layer, (1 << 3) | 2);
        push_varint(&mut layer, name.len() as u64);
        layer.extend_from_slice(name);
        push_varint(&mut layer, (5 << 3) | 0);
        push_varint(&mut layer, 4096);
        for k in keys {
            push_varint(&mut layer, (3 << 3) | 2);
            push_varint(&mut layer, k.len() as u64);
            layer.extend_from_slice(k);
        }
        for v in vals {
            push_varint(&mut layer, (4 << 3) | 2);
            push_varint(&mut layer, v.len() as u64);
            layer.extend_from_slice(v);
        }
        for f in feats {
            push_varint(&mut layer, (2 << 3) | 2);
            push_varint(&mut layer, f.len() as u64);
            layer.extend_from_slice(f);
        }
        let mut wrap = Vec::new();
        push_varint(&mut wrap, (3 << 3) | 2);
        push_varint(&mut wrap, layer.len() as u64);
        wrap.extend_from_slice(&layer);
        wrap
    }

    fn encode_line_feat(tags: &[(u64, u64)], pts: &[(i32, i32)]) -> Vec<u8> {
        let mut tbuf = Vec::new();
        for &(k, v) in tags {
            push_varint(&mut tbuf, k);
            push_varint(&mut tbuf, v);
        }
        let mut gbuf = Vec::new();
        push_varint(&mut gbuf, (1 << 3) | 1);
        push_varint(&mut gbuf, zigzag32(pts[0].0));
        push_varint(&mut gbuf, zigzag32(pts[0].1));
        push_varint(&mut gbuf, (((pts.len() - 1) as u64) << 3) | 2);
        for w in pts.windows(2) {
            push_varint(&mut gbuf, zigzag32(w[1].0 - w[0].0));
            push_varint(&mut gbuf, zigzag32(w[1].1 - w[0].1));
        }
        let mut feat = Vec::new();
        push_varint(&mut feat, (2 << 3) | 2);
        push_varint(&mut feat, tbuf.len() as u64);
        feat.extend_from_slice(&tbuf);
        push_varint(&mut feat, (3 << 3) | 0);
        push_varint(&mut feat, 2);
        push_varint(&mut feat, (4 << 3) | 2);
        push_varint(&mut feat, gbuf.len() as u64);
        feat.extend_from_slice(&gbuf);
        feat
    }

    fn encode_point_feat(tags: &[(u64, u64)], pt: (i32, i32)) -> Vec<u8> {
        let mut tbuf = Vec::new();
        for &(k, v) in tags {
            push_varint(&mut tbuf, k);
            push_varint(&mut tbuf, v);
        }
        let mut gbuf = Vec::new();
        push_varint(&mut gbuf, (1 << 3) | 1);
        push_varint(&mut gbuf, zigzag32(pt.0));
        push_varint(&mut gbuf, zigzag32(pt.1));
        let mut feat = Vec::new();
        push_varint(&mut feat, (2 << 3) | 2);
        push_varint(&mut feat, tbuf.len() as u64);
        feat.extend_from_slice(&tbuf);
        push_varint(&mut feat, (3 << 3) | 0);
        push_varint(&mut feat, 1);
        push_varint(&mut feat, (4 << 3) | 2);
        push_varint(&mut feat, gbuf.len() as u64);
        feat.extend_from_slice(&gbuf);
        feat
    }

    #[test]
    fn bike_router_prefers_cycleway_over_primary_and_extracts_street_and_poi() {
        let _registry_test_guard = FOOT_TILE_TEST_LOCK.lock().unwrap();
        clear_foot_tiles();
        let tx = 8967;
        let ty = 5477;

        // Droga główna primary w linii prostej y=1500 vs droga rowerowa lekko wyżej y=1420.
        let t_keys: [&[u8]; 2] = [b"class", b"subclass"];
        let t_vals = vec![
            encode_str_val(b"primary"),
            encode_str_val(b"path"),
            encode_str_val(b"cycleway"),
            encode_str_val(b"residential"),
        ];
        let t_feats = vec![
            encode_line_feat(&[(0, 0)], &[(1000, 1500), (2200, 1500)]),
            encode_line_feat(
                &[(0, 1), (1, 2)],
                &[(1000, 1500), (1000, 1420), (2200, 1420), (2200, 1500)],
            ),
            encode_line_feat(&[(0, 3)], &[(2200, 1500), (2200, 2100)]),
        ];
        let n_keys: [&[u8]; 2] = [b"name", b"class"];
        let n_vals = vec![
            encode_str_val(b"ul. Legnicka"),
            encode_str_val(b"primary"),
            encode_str_val(b"ul. Zachodnia"),
            encode_str_val(b"residential"),
        ];
        let n_feats = vec![
            encode_line_feat(&[(0, 0), (1, 1)], &[(1000, 1460), (2200, 1460)]),
            encode_line_feat(&[(0, 2), (1, 3)], &[(2200, 1500), (2200, 2100)]),
        ];
        let p_keys: [&[u8]; 3] = [b"name", b"class", b"subclass"];
        let p_vals = vec![
            encode_str_val(b"Orlen"),
            encode_str_val(b"fuel"),
            encode_str_val(b"fuel"),
        ];
        let p_feats = vec![encode_point_feat(&[(0, 0), (1, 1), (2, 2)], (2180, 1470))];

        let mut tile = Vec::new();
        tile.extend_from_slice(&encode_layer(b"transportation", &t_keys, &t_vals, &t_feats));
        tile.extend_from_slice(&encode_layer(b"transportation_name", &n_keys, &n_vals, &n_feats));
        tile.extend_from_slice(&encode_layer(b"poi", &p_keys, &p_vals, &p_feats));

        assert!(load_foot_tile(tx, ty, &tile));
        let start = global_grid_to_lat_lon(f64::from(tx * 4096 + 1020), f64::from(ty * 4096 + 1430));
        let end = global_grid_to_lat_lon(f64::from(tx * 4096 + 2200), f64::from(ty * 4096 + 2050));

        let detailed = route_bike_detailed(&[start, end]).expect("bike detailed route");
        assert!(detailed.segments.iter().any(|s| s.road_kind == ROAD_KIND_CYCLEWAY));
        assert!(detailed
            .segments
            .iter()
            .any(|s| s.street_name.as_deref() == Some("ul. Zachodnia")));
        assert!(detailed.pois.iter().any(|p| p.name == "Orlen"));

        let walk = route_walk_detailed(&[start, end]).expect("walk detailed route");
        assert!(walk
            .segments
            .iter()
            .any(|s| s.street_name.as_deref() == Some("ul. Zachodnia")));
        assert!(walk.segments.iter().all(|s| !s.dismount));
        assert!(walk.pois.iter().any(|p| p.name == "Orlen"));
    }
}

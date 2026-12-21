// Skrypt jest częścią dokumentu MapLibre, także w trybie offline.
export const routeOverlayScript = `
var approach = [];
var heading = 0;
var incidentPopup = null;
function updateHeading() {
  if (!vehicleMarker) return;
  var arrow = vehicleMarker.getElement().querySelector(".k-veh-arrow");
  arrow.style.transform = "rotate(" + (heading - map.getBearing()) + "deg)";
}
function setupOverlays() {
  var empty = { type: "FeatureCollection", features: [] };
  var round = { "line-cap": "round", "line-join": "round" };
  map.addSource("approach", { type: "geojson", data: empty });
  map.addLayer({ id: "approach", source: "approach", type: "line", layout: round, paint: {
    "line-color": ["get", "color"], "line-width": 3.5, "line-opacity": 0.78, "line-dasharray": [1.8, 1.6]
  } }, "trasa-poswiata");
  map.addSource("incidents", { type: "geojson", data: empty });
  map.addLayer({ id: "corridors", source: "incidents", type: "line", layout: round,
    filter: ["==", ["geometry-type"], "LineString"], paint: {
      "line-color": ["get", "color"], "line-width": 12, "line-opacity": 0.72, "line-dasharray": [0.8, 0.35]
    } }, "trasa-obwodka");
  map.addLayer({ id: "incident-points", source: "incidents", type: "circle",
    filter: ["==", ["geometry-type"], "Point"], paint: {
      "circle-color": ["get", "color"], "circle-radius": 5, "circle-stroke-width": 2, "circle-stroke-color": P.land
    } });
  map.addLayer({ id: "incident-labels", source: "incidents", type: "symbol",
    filter: ["==", ["geometry-type"], "Point"], layout: {
      "text-field": ["get", "label"], "text-size": 12, "text-font": ["Noto Sans Bold"],
      "text-variable-anchor": ["top", "bottom", "left", "right"], "text-max-width": 10,
      "text-radial-offset": 1.4, "text-padding": 8
    }, paint: { "text-color": ["get", "color"], "text-halo-color": P.land, "text-halo-width": 2 } });
  map.on("click", "incident-labels", function (e) {
    var hit = e.features[0];
    if (incidentPopup) incidentPopup.remove();
    incidentPopup = new maplibregl.Popup({ closeButton: false, offset: 14, maxWidth: "245px" })
      .setLngLat(hit.geometry.coordinates).setText(hit.properties.detail).addTo(map);
  });
}
function setIncidents(items) {
  if (!map || !map.getSource("incidents")) return;
  var features = [];
  items.forEach(function (item) {
    var c = item.coords;
    if (!c.length) return;
    var props = { label: item.label, detail: item.detail, color: item.kind === "delay" ? P.warning : P.error };
    if (c.length > 1) features.push({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: c } });
    var mid = Math.floor(c.length / 2);
    var a = c[mid], b = c[Math.max(0, mid - 1)];
    var pos = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    features.push({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: pos } });
  });
  map.getSource("incidents").setData({ type: "FeatureCollection", features: features });
}
function drawApproach(v) {
  var source = map && map.getSource("approach");
  var hadApproach = approach.length > 1;
  approach = v && v.approach || [];
  if (!source || (!hadApproach && approach.length < 2)) return;
  source.setData({ type: "FeatureCollection", features: approach.length < 2 ? [] : [{
    type: "Feature", properties: { color: v.color }, geometry: { type: "LineString", coordinates: approach }
  }] });
  if (!hadApproach && approach.length > 1 && autoFit && !selectedLeg && initialFitted) fitAll(currentPad, true);
}
function vehiclePadding(pad) {
  var p = (pad || currentPad).slice();
  if (approach.length > 1) {
    p[0] += 36;
    p[2] += 72;
  }
  return paddingObj(p);
}
function fitApproach() {
  var bounds = new maplibregl.LngLatBounds();
  approach.forEach(function (pt) { bounds.extend(pt); });
  map.fitBounds(bounds, { bearing: map.getBearing(), padding: vehiclePadding(currentPad), maxZoom: 16, duration: 400 });
}
`;

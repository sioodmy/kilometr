// Jedna decyzja dla numeru i strzałki. Kropki zachowują współrzędne i obsługę dotyku.
export const vehicleLabelsScript = `
function createLabelGrid(zoom) {
  var grid = Object.create(null);
  var gap = zoom < 14.5 ? 13 : 9;
  return function (point, width, height) {
    var box = { x: point.x, y: point.y, w: width / 2 + gap, h: height / 2 + gap };
    var left = Math.floor((box.x - box.w) / 80), right = Math.floor((box.x + box.w) / 80);
    var top = Math.floor((box.y - box.h) / 64), bottom = Math.floor((box.y + box.h) / 64);
    var keys = [];
    for (var x = left; x <= right; x++) {
      for (var y = top; y <= bottom; y++) {
        var key = x + ":" + y;
        var cell = grid[key];
        if (cell) for (var i = 0; i < cell.length; i++) {
          var b = cell[i];
          if (Math.abs(box.x - b.x) < box.w + b.w && Math.abs(box.y - b.y) < box.h + b.h) return false;
        }
        keys.push(key);
      }
    }
    keys.forEach(function (key) { (grid[key] || (grid[key] = [])).push(box); });
    return true;
  };
}
`;

export const compassCss = `
.k-compass{position:absolute;left:max(12px,env(safe-area-inset-left));top:44%;width:46px;height:46px;
  border:1px solid var(--k-on-surface-variant);border-radius:50%;background:var(--k-surface);
  color:var(--k-on-surface-variant);box-shadow:0 2px 6px #0003;cursor:pointer;padding:9px}
.k-compass svg{display:block;width:100%;height:100%}
`;

export const compassScript = `
function installCompass() {
  var button = document.createElement("button");
  button.className = "k-compass";
  button.setAttribute("aria-label", P.northUp);
  button.title = P.northUp;
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="var(--k-primary)" d="M12 0 19 14 12 11 5 14Z"/><path fill="currentColor" d="M12 24 5 16 12 13 19 16Z"/></svg>';
  button.onclick = function () { map.resetNorth({ duration: 300 }); };
  document.body.appendChild(button);
  function sync() {
    var bearing = map.getBearing();
    button.hidden = Math.abs(bearing) < 0.5;
    button.firstChild.style.transform = "rotate(" + -bearing + "deg)";
  }
  map.on("rotate", sync);
  sync();
}
`;

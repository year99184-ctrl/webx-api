/* WEBX TEST AI — legacy boot helper.
   The PHANTOM shell (index.html) no longer loads this file or any 3D/WebGL
   bundle. It remains as a harmless, dependency-free safety net that hides the
   boot screen if it is ever included on a page. */
(function () {
  'use strict';
  function hide() {
    var screen = document.getElementById('boot-screen');
    if (screen) screen.hidden = true;
    if (document.body) document.body.classList.remove('booting');
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') hide();
  else document.addEventListener('DOMContentLoaded', hide, { once: true });
})();

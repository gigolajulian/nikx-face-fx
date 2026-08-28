'use strict';
/*
 * Effect registry. Loaded before effects/*.js so the packs can register
 * themselves, and before app.js so the app sees a complete list at boot.
 */
var FX = (function () {
  var list = [];
  return {
    list: list,
    register: function (def) {
      if (!def || !def.id || typeof def.draw !== 'function') {
        console.warn('FX.register: bad definition', def); return;
      }
      if (list.some(function (e) { return e.id === def.id; })) {
        console.warn('FX.register: duplicate id "' + def.id + '" ignored'); return;
      }
      def.params = (def.params || ['A', 'B', 'C']).slice(0, 3);
      while (def.params.length < 3) def.params.push('--');
      list.push(def);
    }
  };
})();

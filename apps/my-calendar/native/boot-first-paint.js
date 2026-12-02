// First paint of the Calendar page, inline in calendar.html (build-native.mjs puts this file's text
// into __BOOT_MONTH_SCRIPT__). Plain ES5, no imports: it runs before any other script.
//
// It reads, synchronously from localStorage, the view that was open last time
// ('myapp.calendar.lastView', written on every view change) and the first-paint cache
// ('myapp.calendar.bootCache.v1'), and draws a real first frame of THAT view: day, week, month,
// year or agenda. React then replaces #root and starts with the same stored view, so there is no
// switch after hydration. Nothing here is saved anywhere; it is display only.
//
// Test: tests/calendar-boot-view.test.ts runs this file in Node's vm with a fake document.
try {
	(function () {
		var g = document.querySelector('#boot .g');
		if (!g) return;
		var c = null;
		try { c = JSON.parse(localStorage.getItem('myapp.calendar.bootCache.v1') || 'null'); } catch (e) {}
		var st = (c && c.settings) || {};
		var VIEWS = ['day', 'week', 'month', 'year', 'agenda'];
		var v = null;
		try { v = localStorage.getItem('myapp.calendar.lastView'); } catch (e) {}
		if (VIEWS.indexOf(v) < 0) v = VIEWS.indexOf(st.view) >= 0 ? st.view : 'month';
		var ev = c && Array.isArray(c.events) ? c.events : [];
		var col = { blue: '#3b82f6', green: '#22c55e', red: '#ef4444', yellow: '#eab308', purple: '#a855f7', orange: '#f97316' };
		var H24 = st.use24HourFormat !== false;
		var SOD = typeof st.startOfDayHour === 'number' ? st.startOfDayHour : 8;
		var DN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
		var MN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
		var n = new Date();
		var y = n.getFullYear(), m = n.getMonth();
		var ROW = 48;
		function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]; }); }
		function sod(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
		function same(a, b) { return a.toDateString() === b.toDateString(); }
		function color(e) { return col[e.color] || col.blue; }
		function two(x) { return (x < 10 ? '0' : '') + x; }
		function hlabel(h) { return H24 ? two(h) + ':00' : (h % 12 === 0 ? 12 : h % 12) + ' ' + (h < 12 ? 'AM' : 'PM'); }
		function tlabel(d) { return H24 ? two(d.getHours()) + ':' + two(d.getMinutes()) : (d.getHours() % 12 === 0 ? 12 : d.getHours() % 12) + ':' + two(d.getMinutes()) + (d.getHours() < 12 ? ' AM' : ' PM'); }
		// cached events that touch the day starting at s (ms)
		function onDay(s) {
			var e = s + 864e5, out = [];
			for (var k = 0; k < ev.length && out.length < 200; k++) {
				var a = Date.parse(ev[k].startDate), b = Date.parse(ev[k].endDate);
				if (a < e && b >= s) out.push({ e: ev[k], a: a, b: b });
			}
			return out;
		}
		function dots(s) {
			var l = onDay(s), h = '';
			for (var i = 0; i < l.length && i < 40; i++) h += '<i style="background:' + color(l[i].e) + '"></i>';
			return h;
		}

		function month() {
			var lead = new Date(y, m, 1).getDay(), dim = new Date(y, m + 1, 0).getDate(), rows = Math.ceil((lead + dim) / 7), h = '';
			var w = DN.map(function (d) { return '<div>' + d + '</div>'; }).join('');
			for (var i = 0; i < rows * 7; i++) {
				var d = new Date(y, m, 1 - lead + i), inm = d.getMonth() === m;
				h += '<div class="c' + (inm ? '' : ' o') + (same(d, n) ? ' n' : '') + '"><span class="t">' + d.getDate() + '</span><div>' + dots(sod(d)) + '</div></div>';
			}
			return '<div class="m"><div class="w">' + w + '</div><div class="d" style="grid-template-rows:repeat(' + rows + ',1fr)">' + h + '</div></div>';
		}

		// day (one column) and week (seven columns, Sunday first): header + scrolling hour grid
		function timeGrid(days) {
			var head = '', cols = '', labels = '', i, j;
			for (i = 0; i < days.length; i++) {
				var d = days[i];
				head += '<div class="hd' + (same(d, n) ? ' n' : '') + '"><span>' + DN[d.getDay()] + '</span><b class="t">' + d.getDate() + '</b></div>';
				var s = sod(d), l = onDay(s), blocks = '';
				for (j = 0; j < l.length; j++) {
					var top = Math.max(0, (l[j].a - s) / 36e5) * ROW, bot = Math.min(24, (l[j].b - s) / 36e5) * ROW;
					var t0 = new Date(l[j].a);
					blocks += '<div class="ev" style="top:' + top + 'px;height:' + Math.max(18, bot - top) + 'px;background:' + color(l[j].e) + '"><b>' + esc(l[j].e.title) + '</b> ' + tlabel(t0) + '</div>';
				}
				cols += '<div class="cl">' + blocks + '</div>';
			}
			for (i = 0; i < 24; i++) labels += '<div class="hl">' + (i ? '<span>' + hlabel(i) + '</span>' : '') + '</div>';
			return '<div class="tg"><div class="th"><div class="hc"></div>' + head + '</div><div class="sc"><div class="tb"><div class="hc">' + labels + '</div>' + cols + '</div></div></div>';
		}
		function day() { return timeGrid([n]); }
		function week() {
			var st0 = new Date(y, m, n.getDate() - n.getDay()), days = [];
			for (var i = 0; i < 7; i++) days.push(new Date(st0.getFullYear(), st0.getMonth(), st0.getDate() + i));
			return timeGrid(days);
		}

		function year() {
			var h = '';
			for (var mi = 0; mi < 12; mi++) {
				var lead = new Date(y, mi, 1).getDay(), dim = new Date(y, mi + 1, 0).getDate(), cells = '', i;
				for (i = 0; i < lead; i++) cells += '<span></span>';
				for (i = 1; i <= dim; i++) {
					var d = new Date(y, mi, i), has = onDay(sod(d)).length > 0;
					cells += '<span class="' + (same(d, n) ? 'n' : '') + (has ? ' h' : '') + '">' + i + '</span>';
				}
				h += '<div class="ym"><div class="yt">' + MN[mi] + '</div><div class="yg">' + cells + '</div></div>';
			}
			return '<div class="yv">' + h + '</div>';
		}

		function agenda() {
			var t0 = sod(n), list = [], i;
			for (i = 0; i < ev.length; i++) {
				var b = Date.parse(ev[i].endDate), a = Date.parse(ev[i].startDate);
				if (b >= t0) list.push({ e: ev[i], a: a });
			}
			list.sort(function (p, q) { return p.a - q.a; });
			var h = '', last = '';
			for (i = 0; i < list.length && i < 40; i++) {
				var d = new Date(list[i].a), key = d.toDateString();
				if (key !== last) { last = key; h += '<div class="ag">' + DN[d.getDay()] + ', ' + MN[d.getMonth()] + ' ' + d.getDate() + '</div>'; }
				h += '<div class="ai"><i style="background:' + color(list[i].e) + '"></i><b>' + esc(list[i].e.title) + '</b><span>' + tlabel(d) + '</span></div>';
			}
			return '<div class="av">' + h + '</div>';
		}

		var html = v === 'day' ? day() : v === 'week' ? week() : v === 'year' ? year() : v === 'agenda' ? agenda() : month();
		g.outerHTML = '<div class="v v-' + v + '" data-boot-view="' + v + '">' + html + '</div>';
		if (v === 'day' || v === 'week') {
			var sc = document.querySelector('#boot .sc');
			if (sc) sc.scrollTop = Math.max(0, Math.min(23, SOD)) * ROW;
		}
	})();
} catch (e) {}

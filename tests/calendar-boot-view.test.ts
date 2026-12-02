import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

// Runs the inline first-paint script (apps/my-calendar/native/boot-first-paint.js) in a fake
// document, once per saved view, and checks the first frame is that view and nothing else.
const script = fs.readFileSync(path.join(__dirname, "../apps/my-calendar/native/boot-first-paint.js"), "utf8");
const build = fs.readFileSync(path.join(__dirname, "../apps/my-calendar/scripts/build-native.mjs"), "utf8");
const template = fs.readFileSync(path.join(__dirname, "../apps/my-calendar/native/template.html"), "utf8");

function today() {
	const n = new Date();
	const at = (h: number, mi = 0) => new Date(n.getFullYear(), n.getMonth(), n.getDate(), h, mi).toISOString();
	return { n, at };
}

function run(store: Record<string, string>) {
	let out = "";
	let scrollTop = -1;
	const document = {
		querySelector: (sel: string) => {
			if (sel === "#boot .g") return { set outerHTML(v: string) { out = v; } };
			if (sel === "#boot .sc") return { set scrollTop(v: number) { scrollTop = v; } };
			return null;
		},
	};
	vm.runInNewContext(script, { document, localStorage: { getItem: (k: string) => store[k] ?? null } });
	return { out, scrollTop };
}

const cache = (view: string, extra: object = {}) => {
	const { at } = today();
	return JSON.stringify({
		settings: { view, use24HourFormat: true, startOfDayHour: 8, ...extra },
		subjects: [],
		events: [{ id: "e1", title: "Maths <b>", color: "red", startDate: at(9), endDate: at(10, 30), subject: { id: "s", name: "S" } }],
	});
};

describe("calendar first-paint script", () => {
	it("draws the day view with today's cached event and scrolls to the start hour", () => {
		const r = run({ "myapp.calendar.lastView": "day", "myapp.calendar.bootCache.v1": cache("month") });
		expect(r.out).toContain('data-boot-view="day"');
		expect(r.out.match(/class="hl"/g)?.length).toBe(24);
		expect(r.out.match(/class="hd/g)?.length).toBe(1);
		expect(r.out).toContain("Maths &lt;b&gt;");
		expect(r.out).toContain("09:00");
		expect(r.out).toContain("top:432px;height:72px");
		expect(r.out).not.toContain('class="m"');
		expect(r.scrollTop).toBe(8 * 48);
	});
	it("draws the week view with seven day columns", () => {
		const r = run({ "myapp.calendar.lastView": "week", "myapp.calendar.bootCache.v1": cache("week") });
		expect(r.out).toContain('data-boot-view="week"');
		expect(r.out.match(/class="hd/g)?.length).toBe(7);
		expect(r.out.match(/class="cl"/g)?.length).toBe(7);
		expect(r.out.match(/class="ev"/g)?.length).toBe(1);
	});
	it("draws the month grid with a dot for the cached event", () => {
		const r = run({ "myapp.calendar.lastView": "month", "myapp.calendar.bootCache.v1": cache("day") });
		expect(r.out).toContain('data-boot-view="month"');
		expect(r.out.match(/class="c[ "]/g)!.length % 7).toBe(0);
		expect(r.out.match(/<i style/g)?.length).toBe(1);
	});
	it("draws 12 months for the year view", () => {
		const r = run({ "myapp.calendar.lastView": "year", "myapp.calendar.bootCache.v1": cache("year") });
		expect(r.out).toContain('data-boot-view="year"');
		expect(r.out.match(/class="ym"/g)?.length).toBe(12);
		expect(r.out.match(/class="n/g)?.length).toBe(1);
	});
	it("draws the agenda list", () => {
		const r = run({ "myapp.calendar.lastView": "agenda", "myapp.calendar.bootCache.v1": cache("agenda") });
		expect(r.out).toContain('data-boot-view="agenda"');
		expect(r.out.match(/class="ai"/g)?.length).toBe(1);
	});
	it("uses 12-hour labels when the setting says so", () => {
		const r = run({ "myapp.calendar.lastView": "day", "myapp.calendar.bootCache.v1": cache("day", { use24HourFormat: false }) });
		expect(r.out).toContain("9:00 AM");
		expect(r.out).toContain("1 PM");
	});
	it("falls back to the cached settings view, then to month, and ignores junk", () => {
		expect(run({ "myapp.calendar.bootCache.v1": cache("year") }).out).toContain('data-boot-view="year"');
		expect(run({ "myapp.calendar.lastView": "nope", "myapp.calendar.bootCache.v1": cache("agenda") }).out).toContain('data-boot-view="agenda"');
		expect(run({}).out).toContain('data-boot-view="month"');
		expect(run({ "myapp.calendar.bootCache.v1": "{broken" }).out).toContain('data-boot-view="month"');
	});
	it("is wired into the template and the build", () => {
		expect(template).toContain("__BOOT_VIEW_SCRIPT__");
		expect(template).toContain("__BOOT_VIEW_CSS__");
		expect(build).toContain("native/boot-first-paint.js");
	});
});

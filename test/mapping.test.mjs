// Unit tests for the manifest → ioBroker mapping. The fixture is generated LIVE from the installed SDK:
// a synthetic device bound with every capability and every param, once per product of the SDK's catalog, so each read
// and action the SDK can describe is run through the mapping — a new SDK capability is covered without touching this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { products, thingDescription } from "./fixtures/things.mjs";

const require = createRequire(import.meta.url);
const m = require("../build/lib/mapping.js");
const sdk = await import("@mega-yfue/eufy-sdk");

const modules = Object.values(sdk.CAPABILITY_MODULES);
const params = new Set(
    modules.flatMap((mod) => mod.properties.flatMap((p) => [p.paramType, ...(p.readAliases?.map((a) => a.paramType) ?? [])])),
);

function describeEverything(product) {
    const ctx = {
        channel: 0,
        codec: "camera",
        paramIds: params,
        capabilities: new Set(modules.map((x) => x.capability)),
        ...(product ? { model: product, things: thingDescription(product) } : {}),
    };
    const bound = sdk.buildActions(
        modules.filter((x) => x.actions || x.members).map((x) => x.capability),
        { ctx, sink: { dispatch: async () => undefined }, read: () => undefined },
    );
    return sdk.describeCapabilities(bound, ctx);
}

/** Without a product description, and as every product of the SDK's catalog: choices and labels differ per product. */
const byProduct = new Map([undefined, ...products].map((p) => [p ?? "no description", describeEverything(p)]));
const details = byProduct.get("no description");
const everything = [...byProduct].flatMap(([product, caps]) => caps.map((cap) => ({ ...cap, product })));
const TYPES = new Set(["boolean", "number", "string", "mixed", "json", "object", "array", "file"]);

test("SDK fixture is non-trivial", () => {
    assert.ok(products.length > 100);
    assert.ok(details.length > 10);
    assert.ok(details.flatMap((d) => d.reads).length > 50);
});

test("every SDK read maps to a valid ioBroker state", () => {
    for (const cap of everything) {
        for (const r of cap.reads) {
            const { common, codec } = m.readCommon(r);
            const where = `${cap.product}: ${cap.accessor}.${r.accessor} (${r.type}/${r.kind})`;
            assert.ok(TYPES.has(common.type), `${where}: type ${common.type}`);
            assert.ok(common.role && typeof common.role === "string", `${where}: role`);
            assert.equal(common.read, true, where);
            assert.equal(common.write, r.writable, where);
            if (common.type === "boolean") assert.equal(common.states, undefined, `${where}: boolean with states`);
            if (r.kind === "timestamp") assert.equal(codec, "timestamp", where);
            if (r.kind === "percent") assert.equal(common.unit, "%", where);
            for (const v of r.values ?? []) {
                assert.equal(typeof v, common.type, `${where}: choice ${v}`);
                assert.ok(common.states && String(v) in common.states, `${where}: choice ${v} without a label`);
            }
            if (common.states && common.type === "number") {
                for (const k of Object.keys(common.states)) assert.ok(!Number.isNaN(Number(k)), `${where}: state key ${k}`);
            }
            assert.match(m.sanitizeId(r.accessor), /^[A-Za-z0-9_-]+$/, where);
        }
    }
});

test("every SDK action gets a plan; stateful single-arg actions bind to their read", () => {
    for (const cap of everything) {
        for (const a of cap.actions) {
            const p = m.planAction(cap, a);
            const where = `${cap.product}: ${cap.accessor}.${a.name}`;
            if (!a.args) {
                assert.equal(p.kind, "skip", where);
                continue;
            }
            if (a.form === "stateful" && a.reflects && a.args.length === 1 && cap.reads.some((r) => r.accessor === a.reflects)) {
                assert.equal(p.kind, "bindRead", where);
                assert.equal(p.readAccessor, a.reflects);
            } else if (a.form === "stateful" && a.reflects && !cap.reads.some((r) => r.accessor === a.reflects)) {
                assert.equal(p.kind, "skip", `${where}: reflected read absent`);
            } else {
                assert.notEqual(p.kind, "skip", where);
                assert.equal(p.common.write, true, where);
                assert.ok(TYPES.has(p.common.type), `${where}: ${p.common.type}`);
            }
        }
    }
});

// Role / attribute rules of the ioBroker adapter checklist (stateroles.md), applied to every state the mapping can
// produce from the installed SDK.
function checkRole(where, c) {
    const r = c.role;
    if (r.startsWith('value')) {
        assert.equal(c.type, 'number', `${where}: ${r} needs type number`);
        assert.equal(c.write, false, `${where}: ${r} must not be writable`);
    }
    if (r.startsWith('level')) {
        assert.equal(c.type, 'number', `${where}: ${r} needs type number`);
        assert.equal(c.read, true, `${where}: ${r} must be readable`);
        assert.equal(c.write, true, `${where}: ${r} must be writable`);
    }
    if (r.startsWith('switch')) {
        assert.equal(c.type, 'boolean', where);
        assert.equal(c.read, true, `${where}: ${r} must be readable`);
        assert.equal(c.write, true, where);
    }
    if (r.startsWith('indicator') || r.startsWith('sensor')) {
        assert.equal(c.type, 'boolean', where);
        assert.equal(c.write, false, where);
    }
    if (r === 'button') {
        assert.equal(c.read, false, where);
        assert.equal(c.write, true, where);
    }
    // bare level.mode / value.mode and value.brightness (lux) are not valid for these values
    assert.ok(!['level.mode', 'value.mode', 'value.brightness'].includes(r), `${where}: role ${r}`);
}

test('every generated state satisfies the role / attribute rules', () => {
    for (const cap of everything) {
        for (const r of cap.reads) {
            const { common } = m.readCommon(r);
            // a read bound to a stateful action becomes writable in the adapter: check both forms
            checkRole(`${cap.product}: ${cap.accessor}.${r.accessor}`, common);
            checkRole(`${cap.product}: ${cap.accessor}.${r.accessor} (writable)`, m.readCommon({ ...r, writable: true }).common);
        }
        for (const a of cap.actions) {
            const p = m.planAction(cap, a);
            if (p.common) {
                checkRole(`${cap.product}: ${cap.accessor}.${a.name}`, p.common);
            }
        }
    }
});

test("light: spotlightEnabled is a switch driven by light.setEnabled, brightness a dimmer", () => {
    const light = details.find((d) => d.accessor === "light");
    assert.ok(light);
    const set = light.actions.find((a) => a.name === "setEnabled");
    assert.deepEqual(m.planAction(light, set), { kind: "bindRead", action: set, readAccessor: "spotlightEnabled" });
    const enabled = m.readCommon({ ...light.reads.find((r) => r.accessor === "spotlightEnabled"), writable: true }).common;
    assert.equal(enabled.role, "switch");
    const brightness = light.reads.find((r) => r.accessor === "brightness");
    const { common } = m.readCommon(brightness);
    assert.equal(common.type, "number");
    assert.equal(common.unit, "%");
});

test("a product's own choices reach the state (night vision of a T8142)", () => {
    const camera = byProduct.get("T8142").find((d) => d.accessor === "camera");
    const { common } = m.readCommon(camera.reads.find((r) => r.accessor === "nightVision"));
    assert.equal(common.type, "number");
    assert.deepEqual(common.states, { 100: "Off", 102: "Infrared", 103: "Spotlights" });
});

test("signal strength reads get value.rssi", () => {
    const rssiReads = details.flatMap((d) => d.reads.filter((r) => /rssi/i.test(r.accessor) || /rssi/i.test(r.property)));
    assert.ok(rssiReads.length, "SDK exposes rssi reads");
    for (const r of rssiReads) {
        const { common } = m.readCommon(r);
        if (common.type === "number" && !common.write) assert.equal(common.role, "value.rssi", r.accessor);
    }
});

test("lock.lock is a button", () => {
    const lock = details.find((d) => d.accessor === "lock");
    const p = m.planAction(lock, lock.actions.find((a) => a.name === "lock"));
    assert.equal(p.kind, "button");
    assert.equal(p.common.role, "button");
});

test("stateful action whose read is not installed gets no control (as on a real T8142/T8410C)", () => {
    const cap = {
        capability: "camera",
        accessor: "camera",
        reads: [{ accessor: "enabled", property: "enabled", type: "bool", kind: "boolean", writable: false }],
        actions: [],
        undescribedActions: [],
        events: [],
    };
    const flip = { name: "setImageFlipped", form: "stateful", reflects: "imageFlipped", args: [{ name: "on", kind: "boolean" }] };
    const enable = { name: "setEnabled", form: "stateful", reflects: "enabled", args: [{ name: "on", kind: "boolean" }] };
    assert.equal(m.planAction(cap, flip).kind, "skip");
    assert.equal(m.planAction(cap, enable).kind, "bindRead");
});

test("media calls are not offered as buttons", () => {
    const cap = { capability: "camera", accessor: "camera", reads: [], actions: [], undescribedActions: [], events: [] };
    for (const name of ["record", "snapshotStored", "snapshotLive"]) {
        assert.equal(m.planAction(cap, { name, form: "momentary", args: [] }).kind, "skip", name);
    }
});

test("value conversion", () => {
    assert.equal(m.toStateValue(1700000000, "timestamp", "number"), 1700000000000);
    assert.equal(m.fromStateValue(1700000000000, "timestamp", "number"), 1700000000);
    assert.equal(m.toStateValue("42", "raw", "number"), 42);
    assert.equal(m.toStateValue(1, "raw", "boolean"), true);
    assert.equal(m.toStateValue({ a: 1 }, "json", "mixed"), '{"a":1}');
    assert.equal(m.toStateValue(undefined, "raw", "number"), null);
    assert.equal(m.fromStateValue("7", "raw", "number"), 7);
    assert.equal(m.fromStateValue("true", "raw", "boolean"), true);
});

test("JSON arguments: array and object form", () => {
    const args = [{ name: "x", kind: "scalar" }, { name: "y", kind: "scalar", optional: true }];
    assert.deepEqual(m.parseJsonArgs("[1,2]", args), [1, 2]);
    assert.deepEqual(m.parseJsonArgs('{"x":3}', args), [3]);
    assert.deepEqual(m.parseJsonArgs('{"y":4,"x":3}', args), [3, 4]);
});

test("sanitizeId and humanize", () => {
    assert.equal(m.sanitizeId("T8410.ABC 1"), "T8410_ABC_1");
    assert.equal(m.sanitizeId("temp°C§x😀"), "temp_C_x__");
    assert.equal(m.sanitizeId("a-b_C9"), "a-b_C9");
    assert.equal(m.humanize("batteryTemperature"), "Battery temperature");
    assert.equal(m.humanize("smart_light"), "Smart light");
});

test("controls that only some device types have: HomeBase volumes, a treat toss", () => {
    const describe = (capability, ctx) => {
        const full = { channel: 0, paramIds: params, capabilities: new Set([capability]), serial: "T0000N0000000000", ...ctx };
        const bound = sdk.buildActions([capability], {
            ctx: full,
            sink: { dispatch: async () => undefined },
            read: () => undefined,
        });
        return sdk.describeCapabilities(bound, full).find((c) => c.capability === capability);
    };
    const homeBase = { codec: "station", deviceType: 18, model: "T8030" };
    for (const [capability, read, action] of [
        ["siren", "alarmVolume", "setAlarmVolume"],
        ["audio", "promptVolume", "setPromptVolume"],
    ]) {
        const cap = describe(capability, homeBase);
        const plan = m.planAction(cap, cap.actions.find((a) => a.name === action));
        assert.deepEqual([plan.kind, plan.readAccessor], ["bindRead", read]);
        checkRole(read, m.readCommon({ ...cap.reads.find((r) => r.accessor === read), writable: true }).common);
    }
    const treat = describe("treat", { codec: "camera", deviceType: 72, model: "T7400" });
    const toss = m.planAction(treat, treat.actions.find((a) => a.name === "toss"));
    assert.equal(toss.kind, "single");
    assert.deepEqual(Object.keys(toss.common.states), ["near", "middle", "far"]);
    checkRole("treat.toss", toss.common);
});

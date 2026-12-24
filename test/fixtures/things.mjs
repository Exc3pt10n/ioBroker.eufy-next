/**
 * Product descriptions for tests, built from the catalog the SDK ships. The real ones come from the eufy cloud; since
 * SDK 0.7 most settings of a device exist only when its product's description lists them.
 */
import { catalog } from "@mega-yfue/eufy-sdk/catalog";

/** Every product code the catalog knows. */
export const products = [...new Set(Object.values(catalog.properties).flatMap((vs) => vs.flatMap((v) => v.products)))].sort();

/** The description of one product, in the shape the SDK's `AvailabilityContext.things` takes. */
export function thingDescription(product) {
    const properties = {};
    for (const [identifier, variants] of Object.entries(catalog.properties)) {
        const v = variants.find((x) => x.products.includes(product));
        if (!v) continue;
        properties[identifier] = {
            identifier,
            accessMode: v.access,
            type: v.type,
            members: (v.options ?? []).map(([value, desc]) => ({
                value,
                desc,
                isDefault: false,
                ...(v.wireValues?.[value] !== undefined ? { wireValue: v.wireValues[value] } : {}),
            })),
            min: v.min,
            max: v.max,
            step: v.step,
            unit: v.unit,
            readConditions: [],
            availableConditions: [],
        };
    }
    return {
        productCode: product,
        version: "",
        updateTime: 0,
        largeVersion: 0,
        largeVersionUpdateTime: 0,
        bundle: { id: "", path: "", zipId: "", zipPath: "" },
        properties,
        actions: {},
        events: {},
    };
}

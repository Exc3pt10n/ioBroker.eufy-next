/** The last camera events with their pictures, as the JSON state `info.recentEvents` shows them (newest first). */
export interface HistoryEntry {
    /** When the adapter received the event (ms). */
    time: number;
    /** Serial number of the camera. */
    device: string;
    name: string;
    event: string;
    /** Address of the picture in the ioBroker file system; empty while (or when) there is none. */
    image: string;
}

export class EventHistory {
    private entries: HistoryEntry[] = [];
    /** Which entries show the same thumbnail: one detection can arrive as several events. */
    private readonly thumbnails = new WeakMap<HistoryEntry, string>();

    public constructor(private readonly max: number) {}

    /** Take over the list of the last run; anything unreadable counts as empty. */
    public load(json: unknown): void {
        try {
            const list = JSON.parse(String(json)) as unknown;
            this.entries = (Array.isArray(list) ? (list as Partial<HistoryEntry>[]) : [])
                .filter(
                    (e): e is HistoryEntry =>
                        typeof e?.time === 'number' &&
                        [e.device, e.name, e.event, e.image].every(v => typeof v === 'string'),
                )
                .slice(0, this.max);
        } catch {
            this.entries = [];
        }
    }

    /**
     * Add an event.
     *
     * @param entry the event
     * @param thumbnail address of its thumbnail in the cloud
     * @returns the events that dropped out of the list
     */
    public add(entry: HistoryEntry, thumbnail?: string): HistoryEntry[] {
        if (thumbnail) {
            this.thumbnails.set(entry, thumbnail);
            entry.image ||= this.entries.find(e => e.image && this.thumbnails.get(e) === thumbnail)?.image ?? '';
        }
        this.entries.unshift(entry);
        return this.entries.splice(this.max);
    }

    /** Set the picture of an event, and of those with the same thumbnail. False when it is not in the list any more. */
    public setImage(entry: HistoryEntry, image: string): boolean {
        if (!this.entries.includes(entry)) {
            return false;
        }
        const thumbnail = this.thumbnails.get(entry);
        for (const e of this.entries) {
            if (e === entry || (thumbnail && this.thumbnails.get(e) === thumbnail)) {
                e.image = image;
            }
        }
        return true;
    }

    /** Whether an event of the list shows this picture. */
    public shows(image: string): boolean {
        return this.entries.some(e => e.image === image);
    }

    public toJSON(): HistoryEntry[] {
        return this.entries;
    }
}

/** Whose face a HomeBase 3 recognised: the name given in the eufy app, and its number; empty and 0 when nobody's. */
export function recognisedPerson(event: Record<string, unknown>): { name: string; id: number } {
    const { person_id: id, nick_name: name } = event;
    // without a number `nick_name` would not be a person's
    return typeof id === 'number' && id > 0 && typeof name === 'string' && name ? { name, id } : { name: '', id: 0 };
}

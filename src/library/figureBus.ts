type Listener = () => void;

/** Figures land on disk after the text does; this tells the one waiting view. */
const listeners = new Map<string, Set<Listener>>();

function key(docId: string, index: number) {
  return `${docId}#${index}`;
}

export const figureBus = {
  on(docId: string, index: number, fn: Listener) {
    const k = key(docId, index);
    let set = listeners.get(k);
    if (!set) listeners.set(k, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (!set!.size) listeners.delete(k);
    };
  },
  emit(docId: string, index: number) {
    listeners.get(key(docId, index))?.forEach((fn) => fn());
  },
};

/** F9 (#875): broker between the trust ask (inside a turn) and the app's consent overlay. */
export interface ConsentBridge {
  ask(folder: string): Promise<boolean>;
  answer(accept: boolean): void;
  current(): string | undefined;
  subscribe(listener: (folder: string | undefined) => void): () => void;
}

export function createConsentBridge(): ConsentBridge {
  let folder: string | undefined;
  let resolve: ((accept: boolean) => void) | undefined;
  let listener: ((folder: string | undefined) => void) | undefined;
  const notify = (): void => listener?.(folder);
  return {
    ask(next) {
      if (resolve !== undefined) resolve(false);
      return new Promise<boolean>((done) => {
        resolve = done;
        folder = next;
        notify();
      });
    },
    answer(accept) {
      const done = resolve;
      resolve = undefined;
      folder = undefined;
      notify();
      done?.(accept);
    },
    current: () => folder,
    subscribe(next) {
      listener = next;
      next(folder);
      return () => {
        if (listener === next) listener = undefined;
      };
    },
  };
}

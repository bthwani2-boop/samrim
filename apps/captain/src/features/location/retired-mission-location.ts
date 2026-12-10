const retiredTask = "bthwani.captain.mission-location.v1";

type NativeRegistration = Readonly<{
  isTaskRegisteredAsync(taskName: string): Promise<boolean>;
  stopLocationUpdatesAsync(taskName: string): Promise<void>;
}>;

/**
 * Retire only the old persistent Expo Location registration. No task definition,
 * collection, position cache, permission request or owner transport is admitted.
 * A successful stop call alone is not evidence that registration is absent.
 */
export function createRetiredMissionLocationCleanup(native: NativeRegistration) {
  let pending: Promise<boolean> | undefined;

  return function reconcileRegistration(): Promise<boolean> {
    if (pending) return pending;

    const attempt = Promise.resolve().then(async () => {
      try {
        const registered = await native.isTaskRegisteredAsync(retiredTask);
        if (registered === false) return true;
        if (registered !== true) return false;
        try {
          await native.stopLocationUpdatesAsync(retiredTask);
        } catch {
          // The native call may have succeeded before its response failed,
          // or the SDK may have concurrently retired the undefined task.
          // Reconcile the actual registration instead of retrying blindly.
        }
        return (await native.isTaskRegisteredAsync(retiredTask)) === false;
      } catch {
        return false;
      }
    });
    pending = attempt;
    void attempt.then(() => { pending = undefined; });
    return attempt;
  };
}

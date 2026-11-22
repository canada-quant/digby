/**
 * SEC-10 (2026-11-20): CrossModelController's route handlers live in handler-group classes, one file per area
 * (the sibling crossmodel-controller.<area>.ts files). mixinHandlerGroups copies each group's prototype methods
 * onto the controller's prototype, descriptor for descriptor (non-enumerable, exactly as a class body defines them), so
 * the controller stays ONE flat class: `controller.streamQuery` is an own prototype method of
 * CrossModelController as before, jest.spyOn(CrossModelController.prototype, …) keeps working, and the default
 * export is still `new CrossModelController()`. A name defined twice throws at load instead of silently
 * shadowing a handler.
 *
 * The handlers never read `this` (the 9ea25082 invariant — Express calls a bare route callback with no
 * receiver), so which class body a method was written in makes no difference to how it runs.
 */
export function mixinHandlerGroups(target: { prototype: object; name: string }, groups: ReadonlyArray<{ prototype: object }>): void {
  for (const group of groups) {
    for (const key of Object.getOwnPropertyNames(group.prototype)) {
      if (key === 'constructor') continue;
      if (Object.prototype.hasOwnProperty.call(target.prototype, key)) {
        throw new Error(`${target.name}: handler ${key} is defined twice`);
      }
      Object.defineProperty(target.prototype, key, Object.getOwnPropertyDescriptor(group.prototype, key)!);
    }
  }
}

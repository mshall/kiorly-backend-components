/** Process-level record that a real `PrismaService` was constructed. `PrismaModule.configure` refuses to run after that point (call order is part of its contract). */
let constructed = false;
export function markPrismaServiceConstructed(): void { constructed = true; }
export function hasPrismaServiceBeenConstructed(): boolean { return constructed; }
export function resetPrismaServiceConstructedForTests(): void { constructed = false; }

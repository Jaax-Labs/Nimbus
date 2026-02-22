import { routerStatus } from "./router.js";

/** Returns detailed provider budget information.
 * @returns Mapping of provider envKey to its budget metrics.
 */
export function getProviderBudgets() {
  const { budgets } = routerStatus();
  return budgets;
}

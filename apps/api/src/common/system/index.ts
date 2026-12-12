// Platform side of module switches and maintenance mode (backlog P10-12, ADR-0091).
export {
  AvailableDuringMaintenance,
  MAINTENANCE_EXEMPT_METADATA,
  RequiresModule,
  SYSTEM_MODULE_METADATA,
  isMaintenanceExempt,
  routeSystemModule,
} from './system.metadata.js';

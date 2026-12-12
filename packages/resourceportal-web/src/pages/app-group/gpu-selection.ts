export type GpuSelectionOption = {
  uuid: string;
  status: string;
  selectable?: boolean;
};

/** Older API revisions only exposed physical availability through status. */
export function isGpuSelectable(device: GpuSelectionOption): boolean {
  return device.selectable ?? device.status === "Available";
}

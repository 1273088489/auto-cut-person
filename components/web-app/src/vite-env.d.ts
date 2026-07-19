/// <reference types="vite/client" />

interface Window {
  __AUTO_CUT_CONFIG__?: {
    controlPlaneBaseUrl: string;
    workspaceId: string;
    projectId?: string;
  };
  __AUTO_CUT_SESSION__?: {
    getAccessToken: () => string | Promise<string>;
  };
}

interface ImportMetaEnv {
  readonly VITE_CONTROL_PLANE_BASE_URL?: string;
  readonly VITE_CONTROL_PLANE_WORKSPACE_ID?: string;
  readonly VITE_CONTROL_PLANE_PROJECT_ID?: string;
}

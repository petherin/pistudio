import type { ExtensionAPI, ProviderModelConfig } from "@mariozechner/pi-coding-agent";
import { createCursorExecBridge, setCursorExecBridge } from "./cursor-exec-bridge";
import { fetchCursorUsableModels } from "./cursor-models";
import { loginCursor, refreshCursorToken } from "./cursor-oauth";
import { resetCursorConversation, streamCursorChat } from "./cursor-provider";
import { installPiNativeToolHack } from "./pi-native-tool-hack";
export interface CursorExtensionDeps {
    baseUrl: string;
    fallbackModels: ProviderModelConfig[];
    fetchCursorUsableModels: typeof fetchCursorUsableModels;
    loginCursor: typeof loginCursor;
    refreshCursorToken: typeof refreshCursorToken;
    streamCursorChat: typeof streamCursorChat;
    resetCursorConversation: typeof resetCursorConversation;
    createCursorExecBridge: typeof createCursorExecBridge;
    setCursorExecBridge: typeof setCursorExecBridge;
    installPiNativeToolHack: typeof installPiNativeToolHack;
}
export declare function createCursorExtension(deps?: CursorExtensionDeps): (pi: ExtensionAPI) => void;
declare const _default: (pi: ExtensionAPI) => void;
export default _default;

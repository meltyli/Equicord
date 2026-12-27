/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { EquicordDevs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import { sleep } from "@utils/misc";
import definePlugin from "@utils/types";
import type { User } from "@vencord/discord-types";
import { Menu, showToast, UserStore } from "@webpack/common";

interface KrispNode extends AudioWorkletNode {
    enable(): void;
    dispose(): void;
}

interface KrispSdk {
    createNoiseFilter(context: AudioContext): Promise<KrispNode>;
}

interface VoiceOutput {
    id: string;
    audioContext: AudioContext;
    audioElement: HTMLAudioElement;
    stream: MediaStream;
    playAudio(element: HTMLAudioElement): Promise<void>;
    /** Only set by VolumeBooster, which plays through it instead of audioElement */
    gainNode?: GainNode;
}

const logger = new Logger("KrispUsers");
const settings = definePluginSettings({}).withPrivateSettings<{ userIds?: string[]; }>();

const outputs = new Set<VoiceOutput>();
const filters = new Map<VoiceOutput, { track: MediaStreamTrack; controller: AbortController; }>();

let loadKrisp: () => Promise<KrispSdk>;

async function applyKrisp(output: VoiceOutput, track: MediaStreamTrack, signal: AbortSignal) {
    const { audioContext, audioElement, gainNode } = output;

    const krisp = await (await loadKrisp()).createNoiseFilter(audioContext);
    if (signal.aborted) return krisp.dispose();
    signal.addEventListener("abort", () => krisp.dispose(), { once: true });

    await Promise.race([
        new Promise(resolve => krisp.addEventListener("ready", resolve, { once: true })),
        sleep(20_000).then(() => { throw new Error("Krisp took too long to load"); })
    ]);
    if (signal.aborted) return;

    // Krisp only outputs one channel, so stereo input would play in one ear
    krisp.channelCount = 1;
    krisp.channelCountMode = "explicit";
    krisp.enable();

    const source = audioContext.createMediaStreamSource(new MediaStream([track]));
    source.connect(krisp);

    let restore: () => void;
    if (gainNode) {
        const krispGain = output.gainNode = audioContext.createGain();
        krispGain.gain.value = gainNode.gain.value;
        krisp.connect(krispGain).connect(audioContext.destination);
        gainNode.disconnect();

        restore = () => {
            krispGain.disconnect();
            gainNode.gain.value = krispGain.gain.value;
            gainNode.connect(audioContext.destination);
            output.gainNode = gainNode;
        };
    } else {
        // Chromium only sends WebRTC audio to Web Audio while a media element is playing it
        const keepAlive = new Audio();
        keepAlive.muted = true;
        keepAlive.autoplay = true;
        keepAlive.srcObject = output.stream;

        const destination = audioContext.createMediaStreamDestination();
        krisp.connect(destination);
        audioElement.srcObject = destination.stream;
        output.playAudio(audioElement);

        restore = () => {
            keepAlive.srcObject = null;
            audioElement.srcObject = output.stream;
            output.playAudio(audioElement);
        };
    }

    signal.addEventListener("abort", () => {
        restore();
        source.disconnect();
        krisp.disconnect();
    }, { once: true });
}

function removeKrisp(output: VoiceOutput) {
    filters.get(output)?.controller.abort();
    filters.delete(output);
}

function updateOutput(output: VoiceOutput) {
    const track = output.stream.getAudioTracks().at(0);
    const enabled = settings.store.userIds?.includes(output.id);
    if (enabled && track && filters.get(output)?.track === track) return;

    removeKrisp(output);
    if (!enabled || !track) return;

    const controller = new AbortController();
    filters.set(output, { track, controller });
    applyKrisp(output, track, controller.signal).catch(error => {
        if (controller.signal.aborted) return;
        controller.abort();
        logger.error("Failed to apply Krisp", error);
        showToast({ text: "Couldn't apply Krisp, playing the original audio.", variant: "critical" });
    });
}

const UserContextMenuPatch: NavContextMenuPatchCallback = (children, { user }: { user?: User; }) => {
    const { userIds = [] } = settings.use(["userIds"]);
    if (!user || user.id === UserStore.getCurrentUser().id) return;

    const checked = userIds.includes(user.id);

    children.push(
        <Menu.MenuGroup>
            <Menu.MenuCheckboxItem
                id="vc-krisp-user"
                label="Apply Krisp"
                checked={checked}
                action={() => {
                    settings.store.userIds = checked ? userIds.filter(id => id !== user.id) : [...userIds, user.id];
                    outputs.forEach(updateOutput);
                }}
            />
        </Menu.MenuGroup>
    );
};

export default definePlugin({
    name: "KrispUsers",
    description: "Right click a user to apply Krisp noise suppression to the voice you hear from them.",
    tags: ["Voice", "Utility"],
    authors: [EquicordDevs.meltyli],
    settings,
    patches: [
        {
            find: "krisp_browser_models",
            group: true,
            replacement: [
                {
                    match: /(?=async enable\(\)\{.{0,600}?(\(\i\?\?\(\i=\(async\(\)=>\{.{0,600}?\}\)\(\)\)\)))/,
                    replace: "static{$self.setKrispLoader(()=>$1)}"
                },
                {
                    match: /this\.outputs\[\i\]=(\i)\),\1\.addTrack\(\i\)(?=\})/,
                    replace: "$&,this.context===\"default\"&&$self.onOutput($1)"
                },
                {
                    match: /destroy\(\)\{(?=this\.audioElement\?\.pause\(\))/,
                    replace: "$&$self.onOutputDestroyed(this);"
                }
            ]
        }
    ],

    contextMenus: {
        "user-context": UserContextMenuPatch
    },

    stop() {
        [...filters.keys()].forEach(removeKrisp);
    },

    setKrispLoader(loader: typeof loadKrisp) {
        loadKrisp = loader;
    },

    onOutput(output: VoiceOutput) {
        outputs.add(output);
        updateOutput(output);
    },

    onOutputDestroyed(output: VoiceOutput) {
        outputs.delete(output);
        removeKrisp(output);
        output.gainNode?.disconnect();
    }
});

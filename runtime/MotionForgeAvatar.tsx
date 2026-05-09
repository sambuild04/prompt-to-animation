/* React wrapper for the Motion Forge Avatar runtime.
 *
 * Drop-in component for React apps (e.g. Samuel / screen-voice-agent):
 *
 *   <MotionForgeAvatar
 *     src="/avatars/samuel-fox/"
 *     expression={agentState}      // "thinking" | "speaking" | "listening" | ...
 *     gesture={lastReaction}       // "nod" | "wave" | undefined
 *     audioStream={micStream}      // optional — drives lipsync amplitude
 *     onClick={() => agent.greet()}
 *     onReady={() => setAvatarReady(true)}
 *   />
 */

import { useEffect, useRef } from "react";
import { MotionForgeAvatar as Runtime } from "./motion-forge-avatar.js";
import type { MotionForgeAvatarOptions } from "./motion-forge-avatar";

export interface MotionForgeAvatarProps extends MotionForgeAvatarOptions {
  expression?: string;
  gesture?: string | null;
  lipsyncAmplitude?: number;
  audioStream?: MediaStream | null;
  className?: string;
  style?: React.CSSProperties;
  onReady?: () => void;
  onClick?: () => void;
  onHover?: () => void;
  onLeave?: () => void;
  onError?: (error: Error) => void;
}

export function MotionForgeAvatar(props: MotionForgeAvatarProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const avatarRef = useRef<Runtime | null>(null);
  const lastGestureRef = useRef<string | null>(null);
  const audioStopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let cancelled = false;
    const avatar = new Runtime({
      src: props.src,
      crossFadeMs: props.crossFadeMs,
      blinkIntervalRange: props.blinkIntervalRange,
      blinkExpression: props.blinkExpression,
      blinkDurationMs: props.blinkDurationMs,
      speakingExpression: props.speakingExpression,
      defaultExpression: props.defaultExpression,
      background: props.background,
      pixelRatio: props.pixelRatio,
      aspect: props.aspect,
      autoBlink: props.autoBlink,
      cursor: props.cursor,
    });
    avatarRef.current = avatar;

    avatar
      .load()
      .then(() => {
        if (cancelled) return;
        if (containerRef.current) avatar.mount(containerRef.current);
        if (props.expression) avatar.express(props.expression);
        if (typeof props.lipsyncAmplitude === "number") {
          avatar.setLipsyncAmplitude(props.lipsyncAmplitude);
        }
        props.onReady?.();
      })
      .catch((error: Error) => {
        if (!cancelled) props.onError?.(error);
      });

    if (props.onClick) avatar.on("click", props.onClick);
    if (props.onHover) avatar.on("hover", props.onHover);
    if (props.onLeave) avatar.on("leave", props.onLeave);

    return () => {
      cancelled = true;
      audioStopRef.current?.();
      audioStopRef.current = null;
      avatar.destroy();
      avatarRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.src]);

  useEffect(() => {
    if (avatarRef.current && props.expression) {
      avatarRef.current.express(props.expression);
    }
  }, [props.expression]);

  useEffect(() => {
    const avatar = avatarRef.current;
    if (!avatar) return;
    if (!props.gesture) return;
    if (lastGestureRef.current === props.gesture) return;
    lastGestureRef.current = props.gesture;
    avatar.gesture(props.gesture).catch(() => {});
  }, [props.gesture]);

  useEffect(() => {
    const avatar = avatarRef.current;
    if (!avatar) return;
    if (typeof props.lipsyncAmplitude === "number") {
      avatar.setLipsyncAmplitude(props.lipsyncAmplitude);
    }
  }, [props.lipsyncAmplitude]);

  useEffect(() => {
    const avatar = avatarRef.current;
    if (!avatar) return;
    audioStopRef.current?.();
    audioStopRef.current = null;
    if (props.audioStream) {
      audioStopRef.current = avatar.attachAudioStream(props.audioStream);
    }
    return () => {
      audioStopRef.current?.();
      audioStopRef.current = null;
    };
  }, [props.audioStream]);

  return (
    <div
      ref={containerRef}
      className={props.className}
      style={{ display: "block", lineHeight: 0, ...props.style }}
    />
  );
}

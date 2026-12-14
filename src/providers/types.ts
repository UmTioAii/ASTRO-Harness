import type { AttachmentMeta } from "../attachments/model";
import type { AppliedCallProfile, CallSelection } from "../call-profile";

/** Parte de imagem de uma mensagem (só runtime; bytes nunca são persistidos). */
export interface ImagePart {
  mediaType: string;
  dataBase64: string;
}

/** Mensagem no formato de chat do protocolo OpenAI. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Metadado de anexo (ADR-0026): persistível; nunca carrega o payload. */
  attachments?: AttachmentMeta[];
  /** Imagens do turno (ADR-0026): só runtime, nunca persistidas. */
  images?: ImagePart[];
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

/** Modelo sem `capabilities.vision` recebeu uma mensagem com imagem. */
export class VisionUnsupportedError extends Error {
  readonly code = "vision_unsupported";
  constructor(message: string) {
    super(message);
    this.name = "VisionUnsupportedError";
  }
}

/** Chamada de tool devolvida pelo modelo. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** Definição de uma tool exposta ao modelo. */
export interface ToolDef {
  name: string;
  description: string;
  parameters: object;
}

export interface CompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  /** Profile da model pool que originou a chamada (F-31); roteia o fallback de profile. */
  profile?: string;
  /** Lado do modelRouting (#58): sumarização/classificação é cheap; ausente = strong. */
  purpose?: ModelPurpose;
  /** Escolha runtime do call profile (E1–E5); ausente = defaults do modelo. */
  call?: CallSelection;
  /** Receives text deltas when the provider supports streaming (T3). */
  onToken?: (text: string) => void;
  /**
   * Live reasoning deltas (#679): called per chunk when the model card declares a
   * reasoning channel; never mixed into `onToken`. A provider without a reasoning
   * channel never calls it.
   */
  onReasoningDelta?: (text: string) => void;
  /** Live answer chunk (#729): the same text that reaches `onToken`, for the turn event stream. */
  onAnswerDelta?: (text: string) => void;
}

/** Propósito da chamada no roteamento barato/forte (#58). */
export type ModelPurpose = "cheap" | "strong";

/** Uma troca de profile durante um completion (F-31); `reason` é a classe do erro. */
export interface FallbackRecord {
  profile: string;
  from_provider: string;
  to_provider: string;
  reason: ErrorClass;
}

export interface CompletionResponse {
  content: string;
  toolCalls: ToolCall[];
  usage: { inputTokens: number; outputTokens: number };
  /** Nome do provider que atendeu (C6); fallback registra o real, não o wrapper. */
  provider?: string;
  /** Model id efetivo que atendeu (F-31): profile de fallback pode trocar o modelo. */
  model?: string;
  /** Trocas de profile até o atendimento (F-31); ausente quando o primário atendeu. */
  fallbacks?: FallbackRecord[];
  /** Perfil aplicado à chamada (E7): lvl/effort/thinking e proibidos removidos. */
  call?: AppliedCallProfile;
  /**
   * Runtime-only reasoning (#600, #661): assembled from `reasoning_content` or
   * Responses reasoning summaries when the model card declares reasoning. Never
   * persisted, replayed or sent back (I-03); absent without a reasoning channel.
   */
  reasoning?: string;
}

/** Contrato de um provider de chat completion. */
export interface Provider {
  complete(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResponse>;
  /**
   * The credential source the next call will resolve (#1005), for kinds that can
   * name it — `vault:<entryId>` or the declared file otherwise — and `undefined`
   * when no single usable grant can be resolved (unreadable vault, more than one
   * active grant, or an unusable entry). Sampled before the call: a concurrent
   * vault change between the event and the request can make it diverge (accepted
   * limitation, #1005). Absent for providers that do not distinguish sources, and
   * wrappers such as the fallback chain do not forward it — query the leaf. It
   * must not throw: a throw is contained and only omits the field (I-04).
   *
   * Provenance is unverified for plugin kinds (#1011): `codex-oauth` reports a
   * harness-derived value, a plugin reports whatever it asserts. The audit caps
   * the accepted value and drops anything longer.
   */
  credentialSourceRef?(): string | undefined;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type ErrorClass =
  | "transient_rate_limit"
  | "hard_quota"
  | "auth"
  | "outage"
  | "network_timeout"
  | "invalid_request";

/** Fase de timeout de uma chamada de provider (#475/#519). */
export type TimeoutPhase = "headers" | "chunk" | "total";

/** Resultado observável de uma tentativa de provider (audit `provider.attempt`). */
export interface ProviderAttempt {
  attempt: number;
  durationMs: number;
  outcome: "ok" | "error";
  errorClass?: ErrorClass;
  phase?: TimeoutPhase;
}

export type ProviderAttemptObserver = (event: ProviderAttempt) => void;

/** Erro classificado de provider; `status` é o HTTP status quando há resposta. */
export class ProviderError extends Error {
  errClass: ErrorClass;
  status?: number;
  /** Fase que estourou quando `errClass` é `network_timeout`. */
  phase?: TimeoutPhase;
  /**
   * O provider já esgotou as tentativas internas para esta classe. O fallback
   * não repete a chamada: sem isso, 3 tentativas internas viram 9 chamadas.
   */
  retryExhausted = false;
  /** Piso de espera antes de retentar (ex.: rede inalcançável); em ms. */
  retryFloorMs?: number;

  constructor(errClass: ErrorClass, message: string, status?: number) {
    super(message);
    this.name = "ProviderError";
    this.errClass = errClass;
    this.status = status;
  }
}
/** Requisições que já entregaram token: trocar de provider repetiria o texto. */
export const streamStarted = new WeakSet<object>();
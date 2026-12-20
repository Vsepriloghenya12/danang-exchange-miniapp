import { useEffect, useRef, useState } from "react";
import OwnerDialog from "./OwnerDialog";
import { referralApi } from "../lib/referrals";
import "./owner-broadcast.css";

type Job = {
  id: string;
  created_at: string;
  text: string;
  state: "running" | "done" | "stopped";
  total: number;
  sent: number;
  failed: number;
  unavailable: number;
  unknown: number;
  reason?: string;
};
type Broadcasts = { available: boolean; audience: number; jobs: Job[] };
type Preview = { id: string; audience: number; text: string; label: string; url: string; file: File | null };
const mediaTypes = new Set(["image/jpeg", "image/png", "video/mp4"]);
const reasons: Record<string, string> = {
  bot_token_rejected: "Telegram отклонил токен бота.",
  telegram_unavailable: "Telegram не подтвердил несколько отправок подряд.",
  telegram_rejected: "Telegram отклонил сообщение. Проверьте вложение и ссылку.",
  message_too_long: "Telegram отклонил сообщение из-за длины текста.",
  missing_media: "Файл рассылки недоступен.",
};

export default function OwnerBroadcast({ token }: { token: string }) {
  const [data, setData] = useState<Broadcasts | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [text, setText] = useState("");
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [mediaUrl, setMediaUrl] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState<"test" | "all" | null>(null);
  const [testNotice, setTestNotice] = useState("");
  const busy = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const acceptedId = useRef<string | null>(null);
  const maxText = file ? 1024 : 4096;
  const running = data?.jobs.some(job => job.state === "running") ?? false;

  useEffect(() => {
    let active = true;
    let loading = false;
    async function refresh() {
      if (loading) return;
      loading = true;
      try {
        const result = await referralApi<Broadcasts>(token, "/admin/broadcasts", undefined, AbortSignal.timeout(10_000));
        if (active) {
          setData(result);
          setLoadError("");
          if (acceptedId.current && result.jobs.some(job => job.id === acceptedId.current)) acceptedId.current = null;
        }
      } catch {
        if (active) setLoadError("Не удалось обновить состояние рассылок.");
      } finally { loading = false; }
    }
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, running ? 3_000 : 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [token, reload, running]);

  useEffect(() => {
    if (!file) { setMediaUrl(""); return; }
    const objectUrl = URL.createObjectURL(file);
    setMediaUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);

  function openPreview() {
    setError("");
    setTestNotice("");
    const clean = { text: text.trim(), label: label.trim(), url: url.trim() };
    if (!clean.text && !file) return setError("Введите текст или добавьте файл.");
    if (clean.text.length > maxText) return setError(`Сократите текст до ${maxText} символов.`);
    if (clean.label || clean.url) {
      if (!clean.label || !clean.url) return setError("Заполните название кнопки и ссылку.");
      try {
        const link = new URL(clean.url);
        if (link.protocol !== "https:" || link.username || link.password) throw new Error();
      } catch {
        return setError("Ссылка кнопки должна начинаться с https://.");
      }
    }
    if (!data?.available || !data.audience || running || acceptedId.current) return;
    setPreview({ id: crypto.randomUUID(), audience: data.audience, ...clean, file });
  }

  async function send(mode: "test" | "all") {
    if (!preview || busy.current) return;
    busy.current = true;
    setSending(mode);
    setError("");
    setTestNotice("");
    try {
      const form = new FormData();
      form.set("id", preview.id);
      form.set("expectedAudience", String(preview.audience));
      form.set("text", preview.text);
      form.set("buttonLabel", preview.label);
      form.set("buttonUrl", preview.url);
      if (preview.file) form.set("file", preview.file);
      await referralApi(token, mode === "test" ? "/admin/broadcasts/test" : "/admin/broadcasts", form);
      if (mode === "test") {
        setTestNotice("Тест отправлен. Проверьте личный чат с ботом.");
        return;
      }
      acceptedId.current = preview.id;
      setPreview(null);
      setText("");
      setLabel("");
      setUrl("");
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setNotice("Рассылка запущена. Можно закрыть админку, отправка продолжится.");
    } catch (e) {
      setError(e instanceof Error && e.name === "ReferralApiError" ? e.message
        : mode === "test" ? "Не получили подтверждение. Проверьте личный чат с ботом перед повтором."
        : "Ответ о запуске не получен. Проверьте историю. Повтор в этом окне использует тот же номер рассылки.");
    } finally {
      busy.current = false;
      setSending(null);
      if (mode === "all") setReload(n => n + 1);
    }
  }

  return <section className="adx-broadcast">
    <div className="card">
      <h3>Рассылка в личку</h3>
      <p className="vx-muted">Бот отправит сообщение клиентам в личные чаты. Если человек не запускал бота или заблокировал его, сообщение не доставится.</p>
      {loadError && <p role="alert">{loadError} <button type="button" className="btn" onClick={() => setReload(n => n + 1)}>Обновить</button></p>}
      {!data && !loadError && <p role="status">Загружаем получателей…</p>}
      {data && !data.available && <p role="status">Массовая отправка доступна только в рабочем приложении с базой данных.</p>}
      <form onSubmit={event => { event.preventDefault(); openPreview(); }}>
        <label>Текст сообщения
          <textarea className="input vx-in" rows={6} maxLength={4096} value={text} onChange={event => setText(event.target.value)} />
        </label>
        <small className="vx-muted">{text.length} / {maxText} символов</small>
        <label>Фото или видео <small className="vx-muted">Лимиты Telegram: JPG/PNG до 10 МБ, MP4 до 50 МБ</small>
          <input ref={fileInput} className="input vx-in" type="file" accept="image/jpeg,image/png,video/mp4" onChange={event => {
            const selected = event.target.files?.[0] ?? null;
            setError("");
            if (selected && (!mediaTypes.has(selected.type) || !selected.size)) {
              setFile(null);
              event.target.value = "";
              setError("Выберите JPG, PNG или MP4.");
              return;
            }
            setFile(selected);
          }} />
        </label>
        {file && <div className="adx-broadcast-attachment"><span>{file.name}</span><button type="button" className="btn" onClick={() => {
          setFile(null);
          if (fileInput.current) fileInput.current.value = "";
        }}>Убрать файл</button></div>}
        <div className="adx-broadcast-fields">
          <label>Подпись кнопки <input className="input vx-in" maxLength={64} value={label} onChange={e => setLabel(e.target.value)} placeholder="Открыть приложение" /></label>
          <label>Куда ведёт кнопка <input className="input vx-in" maxLength={2048} value={url} onChange={e => setUrl(e.target.value)} placeholder="https://t.me/…" inputMode="url" /></label>
        </div>
        <small className="vx-muted">Кнопка необязательна. Подойдёт ссылка на мини-приложение, чат или сайт.</small>
        {!preview && error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        <div className="adx-broadcast-footer">
          <span>{running ? "Идёт текущая рассылка" : data?.available ? `Получателей: ${data.audience}` : ""}</span>
          <button type="submit" className="btn adx-newClient" disabled={!data?.available || !data.audience || !!running || !!acceptedId.current || !!loadError}>Предпросмотр</button>
        </div>
      </form>
    </div>
    {data?.available && <div className="card">
      <h3>История рассылок</h3>
      {!data.jobs.length && <p className="vx-muted">Рассылок пока нет.</p>}
      {data.jobs.map(job => {
        const processed = job.sent + job.failed + job.unavailable + job.unknown;
        return <article className="adx-broadcast-job" key={job.id}>
          <div className="adx-broadcast-footer"><strong>{job.text || "Сообщение с файлом"}</strong><time dateTime={job.created_at}>{new Date(job.created_at).toLocaleString("ru-RU")}</time></div>
          {job.state === "running" && <progress aria-label="Обработано получателей" value={processed} max={job.total} />}
          <div>{job.state === "running" ? "Отправляется" : job.state === "done" ? "Завершена" : "Остановлена"} · Обработано {processed} из {job.total}</div>
          <small className="vx-muted">Доставлено: {job.sent} · Недоступно: {job.unavailable} · Ошибок: {job.failed} · Без подтверждения: {job.unknown}</small>
          {job.state === "stopped" && job.reason && <p role="status">{reasons[job.reason] || "Telegram не принял сообщение."}</p>}
        </article>;
      })}
    </div>}
    {preview && <OwnerDialog title="Предпросмотр рассылки" busy={!!sending} className="adx-broadcast-dialog" onClose={() => {
      setPreview(null);
      setError("");
    }}>
      <div className="adx-broadcast-message">
        {preview.file && mediaUrl && (preview.file.type === "video/mp4"
          ? <video src={mediaUrl} controls playsInline preload="metadata" />
          : <img src={mediaUrl} alt="Фото для рассылки" />)}
        {preview.text && <p>{preview.text}</p>}
        {preview.label && <a className="btn" href={preview.url} target="_blank" rel="noreferrer">{preview.label} ↗</a>}
      </div>
      <p>Сообщение будет отправлено от бота в личные чаты. Получателей: <b>{preview.audience}</b>.</p>
      {testNotice && <p role="status">{testNotice}</p>}
      {error && <p role="alert">{error}</p>}
      <footer className="adx-dialogFooter adx-broadcast-actions">
        <button type="button" className="btn" onClick={() => { setPreview(null); setError(""); }} disabled={!!sending}>Назад</button>
        <button type="button" className="btn" onClick={() => void send("test")} disabled={!!sending}>{sending === "test" ? "Отправляем тест…" : "Отправить тест себе"}</button>
        <button type="button" className="btn adx-newClient" onClick={() => void send("all")} disabled={!!sending}>{sending === "all" ? "Запускаем…" : "Отправить всем"}</button>
      </footer>
    </OwnerDialog>}
  </section>;
}

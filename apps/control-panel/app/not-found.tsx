import { Link } from "react-router";

export default function NotFound() {
  return (
    <main aria-labelledby="not-found-title" style={{ maxWidth: 720, margin: "40px auto" }}>
      <h1 id="not-found-title">الصفحة غير موجودة</h1>
      <p>الرابط المطلوب غير متاح. يمكنك العودة إلى لوحة المشغّل.</p>
      <Link to="/">العودة إلى لوحة المشغّل</Link>
    </main>
  );
}

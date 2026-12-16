import { requireStudentOrRedirect } from "@/lib/auth";
import { db } from "@/lib/db";
import { notFound, redirect } from "next/navigation";

// Payment is staff-collected only now — students never get a self-pay
// screen. A bookmarked/stale /c/pay/[id] link sends them back to the order,
// where the amount due (and "pay at the counter") is shown instead.
export default async function PayPage({ params }: { params: Promise<{ id: string }> }) {
  const student = await requireStudentOrRedirect();
  const { id } = await params;

  const order = await db.order.findUnique({ where: { id }, select: { id: true, studentId: true } });
  if (!order || order.studentId !== student.id) {
    notFound();
  }
  redirect(`/c/orders/${order.id}`);
}

import { env } from "cloudflare:workers";
import type { Auth } from "./auth";
import { invitationPage, type InvitationView } from "./pages";

// The invitation accept page. Better Auth's organization endpoints expect a
// signed-in browser session, so the page signs the invitee in and then writes
// the membership through Better Auth's own adapter.
//
// The server sends no email. An admin's invite_member tool returns the link,
// and the link only works for a signed-in user whose email matches the
// invitation.

type InvitationRow = {
  id: string;
  email: string;
  role: string | null;
  status: string;
  organizationId: string;
  orgName: string;
};

const findInvitation = `select i.id, i.email, i.role, i.status,
       i."organizationId" as organizationId, o.name as orgName
from invitation i
join organization o on o.id = i."organizationId"
where i.id = ?1`;

function errorPage(message: string): Response {
  return invitationPage({
    invitationId: "",
    email: "",
    role: "",
    organizationName: "",
    sessionEmail: null,
    accepted: false,
    error: message,
  });
}

export async function handleAcceptInvitation(
  request: Request,
  auth: Auth,
): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return errorPage("This link has no invitation id.");

  const invitation = await env.AUTH_DB.prepare(findInvitation)
    .bind(id)
    .first<InvitationRow>();

  if (!invitation) return errorPage("This invitation does not exist.");

  const session = await auth.api.getSession({ headers: request.headers });

  const view: InvitationView = {
    invitationId: invitation.id,
    email: invitation.email,
    role: invitation.role ?? "member",
    organizationName: invitation.orgName,
    sessionEmail: session?.user.email ?? null,
    accepted: invitation.status === "accepted",
  };

  if (request.method === "POST" && session) {
    const form = await request.formData();
    if (form.get("accept") === "1") {
      if (
        session.user.email.toLowerCase() !== invitation.email.toLowerCase()
      ) {
        return invitationPage({
          ...view,
          error: "You are signed in with a different email than the invitation.",
        });
      }

      if (invitation.status !== "pending") {
        return invitationPage({
          ...view,
          error: "This invitation is no longer pending.",
        });
      }

      const context = await auth.$context;
      const existing = await context.adapter.findOne({
        model: "member",
        where: [
          { field: "organizationId", value: invitation.organizationId },
          { field: "userId", value: session.user.id },
        ],
      });

      if (!existing) {
        await context.adapter.create({
          model: "member",
          data: {
            organizationId: invitation.organizationId,
            userId: session.user.id,
            role: invitation.role ?? "member",
            createdAt: new Date(),
          },
        });
      }

      await context.adapter.update({
        model: "invitation",
        where: [{ field: "id", value: invitation.id }],
        update: { status: "accepted" },
      });

      return invitationPage({ ...view, accepted: true });
    }
  }

  return invitationPage(view);
}

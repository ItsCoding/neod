# shellcheck shell=bash disable=SC2034
# Stage 90: start (or restart) the service, wait until it answers, and mint the setup link.

if ! systemctl is-active --quiet neo.service; then
	log "starting neo.service"
	systemctl start neo.service
elif [ "$NEO_RESTART" -eq 1 ]; then
	log "restarting neo.service"
	systemctl restart neo.service
fi

base="$(local_url)"
healthy=0
for _ in $(seq 1 60); do
	if curl -fsS --max-time 2 -o /dev/null "$base/healthz" 2>/dev/null; then
		healthy=1
		break
	fi
	sleep 1
done
[ "$healthy" -eq 1 ] || die "neod did not answer on $base/healthz within 60 s; see: journalctl -u neo.service"

origins="$(env_get "$NEO_ENV_FILE" NEO_ORIGINS)"
first_origin="${origins%%,*}"
bind="$(env_get "$NEO_ENV_FILE" NEO_BIND)"
port="$(env_get "$NEO_ENV_FILE" NEO_PORT)"
log "NEO_ORIGINS=$origins"
log "add other names to $NEO_ENV_FILE (NEO_ORIGINS), then \`systemctl restart neo\`"
# Listening on loopback only: the link must use the loopback address, and the way in is an ssh tunnel.
if [[ "$bind" == 127.* ]]; then
	loopback="http://127.0.0.1:${port:-8080}"
	case ",$origins," in
	*",$loopback,"*) first_origin="$loopback" ;;
	*) warn "$loopback is not in NEO_ORIGINS; add it to $NEO_ENV_FILE" ;;
	esac
	log "neod listens on $bind only; from your computer: ssh -L ${port:-8080}:127.0.0.1:${port:-8080} $(env_get "$NEO_ENV_FILE" NEO_LOGIN_USER)@$(hostname)"
fi

# A link only while there is no owner. It replaces an earlier one, so exactly one link is ever valid.
# A failed status request is a warning and never reads as "an owner exists".
if status="$(curl -fsS --max-time 5 "$base/trpc/auth.status")"; then
	if [[ "$status" == *'"needsSetup":true'* ]]; then
		token="$("$NEO_BIN" setup-token)"
		[ -n "$token" ] || die "neo setup-token printed no token"
		SETUP_URL="$first_origin/setup?token=$token"
	fi
else
	warn "could not read $base/trpc/auth.status, so no setup link was issued; if there is no owner yet, run: sudo neo setup-token"
fi

# neo Drop's two services (stage 74) start once neo answers: the file process needs the links neo makes when it starts. Without
# waiting; a service that is already running stays as it is (neo's restart restarts the ones that are PartOf it).
systemctl start --no-block neo-drop-files.service neo-drop-public.socket neo-drop-public.service
# the sign-in's socket only: its service is started by a connection, and there is none before a name is published
systemctl start --no-block neo-signin-public.socket

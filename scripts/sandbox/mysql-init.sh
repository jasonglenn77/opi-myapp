#!/bin/sh
# First start of the sandbox MySQL only: let the app's user manage the pristine
# copy that the Reset button restores from (backend/app/sandbox/reset.py).
mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" -e "GRANT ALL PRIVILEGES ON \`myapp_pristine\`.* TO '${MYSQL_USER}'@'%'; FLUSH PRIVILEGES;"

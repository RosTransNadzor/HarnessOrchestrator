Режимы: read-only   workspace-write     danger-full-access

Вызови random_number, запиши полученное число в файл test.txt в рабочей директории, затем прочитай этот файл.

Проверка конфигурации:
npx dsh --profile sdk-minimal `
  --patch ./patch/cordis.patch.yml `
  --patch ./patch/disable.patch.yml `
  --patch ./patch/filesystem.patch.yml `
  --patch ./patch/pwsh.patch.yml `
  --dump-config
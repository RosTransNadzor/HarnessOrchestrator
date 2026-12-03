Режимы: read-only   workspace-write     danger-full-access

Вызови random_number, запиши полученное число в файл test.txt в рабочей директории, затем прочитай этот файл.

Проверка конфигурации:
npx dsh --profile sdk-minimal `
  --patch ./patch/cordis.patch.yml `
  --patch ./patch/disable.patch.yml `
  --patch ./patch/filesystem.patch.yml `
  --patch ./patch/pwsh.patch.yml `
  --dump-config


## Установка 

1. Выполнить ```npm install``` в корне проекта
2. Установить исполняемый файл electron ```npx install-electron --no```
3. Создать .env файл с содержимым:
```
// .env
ENABLE_PWSH=true
ENABLE_FS=true
ENABLE_WEB=true
ENABLE_GIT=true

POLZA_API_KEY=...
JSONSEO_API_KEY=...
```